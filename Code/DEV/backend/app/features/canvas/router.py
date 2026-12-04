import ast
import asyncio
import logging
import math
import re
import time
import uuid
import json
import base64
import urllib.parse
from typing import List, Optional, Dict, Any
from fastapi import APIRouter, Depends, HTTPException, status, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, delete
from sqlalchemy.exc import IntegrityError

from app.db.session import get_db
from app.db.models import CanvasSession, CanvasObject, UserRole
from app.core.security import get_current_token_payload, get_active_teacher_from_payload
from app.core.tenant import require_tenant_context
from app.ai.orchestrator import AIOrchestrator, AIRequest, AIMessage
from app.features.admin.telemetry import estimate_tokens, record_telemetry_event

from pydantic import BaseModel, ConfigDict, Field

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/canvas", tags=["Canvas & Drawing System"])


def _resolve_telemetry_teacher_email(
    token_payload: Optional[dict],
    explicit_teacher_email: Optional[str] = None,
) -> Optional[str]:
    active_email, _, _, _ = get_active_teacher_from_payload(token_payload)
    # If a room token carries an expired active_teacher_exp, ignore stale client teacher_email
    if token_payload and token_payload.get("active_teacher_exp") is not None and active_email is None:
        return None
    cleaned = (explicit_teacher_email or "").strip().lower()
    return cleaned or active_email

# Pydantic Schemas
class CanvasObjectSchema(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    type: str # stroke, shape, formula, text
    geometry_json: str
    style_json: Optional[str] = None
    recognized_as: Optional[str] = None
    order_index: int = 0

class CanvasSessionSchema(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    topic_id: str
    conversation_id: Optional[str] = None
    owner_user_id: str
    objects: List[CanvasObjectSchema] = []

class CanvasObjectsBatchRequest(BaseModel):
    objects: List[CanvasObjectSchema]

class RecognizeFormulaRequest(BaseModel):
    strokes_json: Optional[str] = None
    image_base64: Optional[str] = None # Base64 PNG image of selection area
    mode: Optional[str] = "auto" # auto | math | text | diagram

class RecognizeFormulaResponse(BaseModel):
    formula_text: str
    content_type: str = "handwritten_text"
    transcription: Optional[str] = None
    latex: Optional[str] = None
    plottable_expression: Optional[str] = None
    summary: Optional[str] = None
    concepts: List[str] = []
    detected_language: str = "en"
    provider_used: Optional[str] = None

class PlotRequest(BaseModel):
    formula_text: str

class PlotResponse(BaseModel):
    chart_type: str # line
    labels: List[str]
    series: List[Dict[str, Any]]

# Endpoints
@router.get("/session", response_model=CanvasSessionSchema)
async def get_or_create_canvas_session(
    topic_id: str,
    conversation_id: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload)
):
    institution_id = tenant_id
    user_id = token_payload.get("sub")

    # Look for existing canvas session (tolerates duplicate rows created by concurrent mounts)
    query = select(CanvasSession).where(
        CanvasSession.institution_id == institution_id,
        CanvasSession.topic_id == topic_id,
        CanvasSession.owner_user_id == user_id
    )
    if conversation_id:
        query = query.where(CanvasSession.conversation_id == conversation_id)
    else:
        query = query.where(CanvasSession.conversation_id.is_(None))

    query = query.order_by(CanvasSession.updated_at.desc(), CanvasSession.created_at.desc())
    result = await db.execute(query)
    session_obj = result.scalars().first()

    if not session_obj:
        # Create new canvas session
        session_obj = CanvasSession(
            id=str(uuid.uuid4()),
            institution_id=institution_id,
            conversation_id=conversation_id,
            topic_id=topic_id,
            owner_user_id=user_id
        )
        db.add(session_obj)
        await db.commit()
        await db.refresh(session_obj)

    # Fetch with objects
    query_with_objects = select(CanvasObject).where(
        CanvasObject.canvas_session_id == session_obj.id
    ).order_by(CanvasObject.order_index.asc())
    obj_result = await db.execute(query_with_objects)
    objects = list(obj_result.scalars().all())

    # Map to schema manually since objects are lazy-loaded
    return CanvasSessionSchema(
        id=session_obj.id,
        topic_id=session_obj.topic_id,
        conversation_id=session_obj.conversation_id,
        owner_user_id=session_obj.owner_user_id,
        objects=[
            CanvasObjectSchema(
                id=o.id,
                type=o.type,
                geometry_json=o.geometry_json,
                style_json=o.style_json,
                recognized_as=o.recognized_as,
                order_index=o.order_index
            ) for o in objects
        ]
    )

@router.get("/{session_id}", response_model=CanvasSessionSchema)
async def get_canvas_session(
    session_id: str,
    db: AsyncSession = Depends(get_db),
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload)
):
    institution_id = tenant_id
    query = select(CanvasSession).where(
        CanvasSession.id == session_id,
        CanvasSession.institution_id == institution_id
    )
    result = await db.execute(query)
    session_obj = result.scalar_one_or_none()
    if not session_obj:
        raise HTTPException(status_code=404, detail="Canvas session not found")

    obj_query = select(CanvasObject).where(
        CanvasObject.canvas_session_id == session_id
    ).order_by(CanvasObject.order_index.asc())
    obj_result = await db.execute(obj_query)
    objects = list(obj_result.scalars().all())

    return CanvasSessionSchema(
        id=session_obj.id,
        topic_id=session_obj.topic_id,
        conversation_id=session_obj.conversation_id,
        owner_user_id=session_obj.owner_user_id,
        objects=[
            CanvasObjectSchema(
                id=o.id,
                type=o.type,
                geometry_json=o.geometry_json,
                style_json=o.style_json,
                recognized_as=o.recognized_as,
                order_index=o.order_index
            ) for o in objects
        ]
    )

@router.post("/{session_id}/objects", status_code=status.HTTP_200_OK)
async def save_canvas_objects(
    session_id: str,
    payload: CanvasObjectsBatchRequest,
    db: AsyncSession = Depends(get_db),
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload)
):
    institution_id = tenant_id
    # Verify session access
    session_query = select(CanvasSession).where(
        CanvasSession.id == session_id,
        CanvasSession.institution_id == institution_id
    )
    session_result = await db.execute(session_query)
    session_obj = session_result.scalar_one_or_none()
    if not session_obj:
        # Auto-create session if missing to ensure seamless auto-saving
        session_obj = CanvasSession(
            id=session_id,
            institution_id=institution_id,
            topic_id="dynamic-ai-scope",
            owner_user_id=token_payload.get("sub", "teacher")
        )
        db.add(session_obj)
        try:
            await db.commit()
        except Exception:
            await db.rollback()

    # Deduplicate payload objects by ID (keeping latest state per ID)
    unique_payload_objects = {}
    for obj_data in payload.objects:
        unique_payload_objects[obj_data.id] = obj_data

    payload_ids = set(unique_payload_objects.keys())

    # Fetch existing objects
    existing_query = select(CanvasObject).where(CanvasObject.canvas_session_id == session_id)
    existing_result = await db.execute(existing_query)
    existing_map = {o.id: o for o in existing_result.scalars().all()}

    # Remove objects no longer in payload
    for oid, obj in list(existing_map.items()):
        if oid not in payload_ids:
            await db.delete(obj)

    # Upsert objects safely
    for obj_id, obj_data in unique_payload_objects.items():
        if obj_id in existing_map:
            # Update existing
            o = existing_map[obj_id]
            o.type = obj_data.type
            o.geometry_json = obj_data.geometry_json
            o.style_json = obj_data.style_json
            o.recognized_as = obj_data.recognized_as
            o.order_index = obj_data.order_index
        else:
            # Create new
            o = CanvasObject(
                id=obj_id,
                canvas_session_id=session_id,
                type=obj_data.type,
                geometry_json=obj_data.geometry_json,
                style_json=obj_data.style_json,
                recognized_as=obj_data.recognized_as,
                order_index=obj_data.order_index
            )
            db.add(o)
            existing_map[obj_id] = o

    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        # Fallback: re-sync all session objects cleanly
        await db.execute(delete(CanvasObject).where(CanvasObject.canvas_session_id == session_id))
        for obj_id, obj_data in unique_payload_objects.items():
            o = CanvasObject(
                id=obj_id,
                canvas_session_id=session_id,
                type=obj_data.type,
                geometry_json=obj_data.geometry_json,
                style_json=obj_data.style_json,
                recognized_as=obj_data.recognized_as,
                order_index=obj_data.order_index
            )
            db.add(o)
        await db.commit()

    return {"status": "success", "saved_count": len(unique_payload_objects)}

def analyze_canvas_strokes(strokes_data: List[Dict[str, Any]]) -> Optional[str]:
    """
    Analyzes stroke geometries to detect 2D Coordinate Axis graphs with explicit diagonal lines.
    """
    if not strokes_data or len(strokes_data) < 3:
        return None

    has_vertical_axis = False
    has_horizontal_axis = False
    has_diagonal_line = False

    for stroke in strokes_data:
        rec_as = stroke.get("recognized_as")
        stroke_type = stroke.get("type")
        geom_str = stroke.get("geometry_json", "")

        if rec_as in ["line", "arrow"]:
            try:
                geom = json.loads(geom_str)
                dx = abs(geom.get("x2", 0) - geom.get("x1", 0))
                dy = abs(geom.get("y2", 0) - geom.get("y1", 0))
                if dy > 60 and dx < 20:
                    has_vertical_axis = True
                elif dx > 60 and dy < 20:
                    has_horizontal_axis = True
                elif dx > 40 and dy > 40:
                    has_diagonal_line = True
            except Exception:
                pass

        if stroke_type == "stroke" or not rec_as:
            try:
                points = json.loads(geom_str)
                if isinstance(points, list) and len(points) >= 3:
                    xs = [p.get("x", 0) for p in points if isinstance(p, dict)]
                    ys = [p.get("y", 0) for p in points if isinstance(p, dict)]
                    if xs and ys:
                        dx = max(xs) - min(xs)
                        dy = max(ys) - min(ys)
                        if dy > 80 and dx < 25:
                            has_vertical_axis = True
                        elif dx > 80 and dy < 25:
                            has_horizontal_axis = True
                        elif dx > 50 and dy > 50:
                            has_diagonal_line = True
            except Exception:
                pass

    if has_vertical_axis and has_horizontal_axis and has_diagonal_line:
        return "y = x"

    return None

def _clean_plain_text(value: Any) -> str:
    """Clean AI output for UI cards: unescape literals, remove markdown formatting (**/*/#/`), and preserve math operators."""
    if value is None:
        return ""
    s = str(value).strip()
    if not s:
        return ""
    s = re.sub(r"```(?:json|latex|markdown|text)?\s*", "", s, flags=re.IGNORECASE)
    s = s.replace("```", "")
    if "\\n" in s or "\\t" in s or '\\"' in s or "\\'" in s:
        s = (
            s.replace("\\r\\n", "\n")
            .replace("\\n", "\n")
            .replace("\\t", "  ")
            .replace('\\"', '"')
            .replace("\\'", "'")
        )
    s = re.sub(r"(?m)^\s*[*-]\s+", "• ", s)
    s = re.sub(r"(?m)^\s{0,3}#{1,6}\s+", "", s)
    s = re.sub(r"\*\*([^*]+?)\*\*", r"\1", s)
    s = s.replace("**", "")
    s = re.sub(r"__([^_\n]+?)__", r"\1", s)
    s = re.sub(r"(?<!\S)\*([^*\n]+?)\*(?!\S)", r"\1", s)
    s = re.sub(r"`([^`\n]+?)`", r"\1", s)
    s = s.replace("`", "")
    s = re.sub(r"(?m)(?:^\*+|\*+$)", "", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def _decode_json_string_fragment(raw_fragment: str) -> str:
    """Decode a captured JSON string body, tolerating truncation right after an escape."""
    frag = raw_fragment
    if frag.endswith("\\") and not frag.endswith("\\\\"):
        frag = frag[:-1]
    try:
        return json.loads(f'"{frag}"')
    except Exception:
        return (
            frag.replace("\\r\\n", "\n")
            .replace("\\n", "\n")
            .replace("\\t", "  ")
            .replace('\\"', '"')
            .replace("\\\\", "\\")
        )


def _extract_partial_json_object(cleaned: str) -> Optional[Dict[str, Any]]:
    """Recover fields from truncated JSON objects so raw braces/keys never leak into the UI."""
    if "{" not in cleaned or ":" not in cleaned:
        return None
    recovered: Dict[str, Any] = {}

    for match in re.finditer(r'"([a-zA-Z0-9_]+)"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)', cleaned):
        key = match.group(1)
        if key not in recovered:
            recovered[key] = _decode_json_string_fragment(match.group(2))

    for match in re.finditer(r'"([a-zA-Z0-9_]+)"\s*:\s*\[([^\]]*)(?:\]|$)', cleaned):
        key = match.group(1)
        body = match.group(2)
        obj_items = re.findall(r'\{[^{}]+\}', body)
        if obj_items:
            parsed_objs = []
            for item_str in obj_items:
                try:
                    parsed_objs.append(json.loads(item_str))
                except Exception:
                    pass
            if parsed_objs:
                recovered[key] = parsed_objs
                continue
        str_items = [
            _decode_json_string_fragment(m.group(1))
            for m in re.finditer(r'"((?:\\.|[^"\\])*)"', body)
        ]
        if str_items:
            recovered[key] = str_items

    for match in re.finditer(r'"([a-zA-Z0-9_]+)"\s*:\s*(null|true|false|-?\d+(?:\.\d+)?)', cleaned):
        key = match.group(1)
        if key not in recovered:
            raw_val = match.group(2)
            if raw_val == "null":
                recovered[key] = None
            elif raw_val == "true":
                recovered[key] = True
            elif raw_val == "false":
                recovered[key] = False
            else:
                recovered[key] = float(raw_val) if "." in raw_val else int(raw_val)

    return recovered or None


def _extract_json_object(raw_text: str) -> Optional[Dict[str, Any]]:
    """Extract and parse the first JSON object from model output, tolerating markdown fences or truncation."""
    if not raw_text:
        return None
    cleaned = raw_text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    match = re.search(r"\{[\s\S]*\}", cleaned)
    if match:
        try:
            parsed = json.loads(match.group(0))
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return _extract_partial_json_object(cleaned)


def _summarize_stroke_context(strokes_data: List[Dict[str, Any]]) -> str:
    """Summarize stroke and shape counts to give vision models spatial context."""
    if not strokes_data:
        return ""
    stroke_count = 0
    shape_counts: Dict[str, int] = {}
    text_snippets: List[str] = []
    for item in strokes_data:
        obj_type = item.get("type")
        rec_as = item.get("recognized_as")
        if obj_type == "stroke":
            stroke_count += 1
        elif obj_type == "shape" and rec_as:
            shape_counts[rec_as] = shape_counts.get(rec_as, 0) + 1
        elif obj_type == "text":
            try:
                geom = json.loads(item.get("geometry_json", "{}"))
                if geom.get("text"):
                    text_snippets.append(str(geom["text"]))
            except Exception:
                pass
    parts = [f"{stroke_count} freehand strokes"]
    if shape_counts:
        parts.append("shapes: " + ", ".join(f"{v}x {k}" for k, v in shape_counts.items()))
    if text_snippets:
        parts.append("typed labels: " + "; ".join(text_snippets[:5]))
    return "Canvas telemetry: " + "; ".join(parts)


async def _run_vision_ocr(
    orchestrator: AIOrchestrator,
    tenant_id: str,
    image_base64: Optional[str],
    strokes_json: Optional[str],
    mode: str = "auto"
) -> RecognizeFormulaResponse:
    """Universal multimodal handwriting, equation, diagram, and multi-language OCR engine."""
    strokes_data: List[Dict[str, Any]] = []
    if strokes_json:
        try:
            parsed_strokes = json.loads(strokes_json)
            if isinstance(parsed_strokes, list):
                strokes_data = parsed_strokes
        except Exception:
            pass

    heuristic_result = analyze_canvas_strokes(strokes_data)
    telemetry_hint = _summarize_stroke_context(strokes_data)

    system_prompt = (
        "You are an ultra-accurate multimodal AI Handwriting OCR, Mathematical Equation Parser, "
        "Scientific Diagram Interpreter, and Multilingual Whiteboard Transcription Engine.\n"
        "You must read WHATEVER a human wrote or drew on the whiteboard with near-100% fidelity:\n"
        "1. Handwritten text in any style (neat, messy, cursive, slanted, multi-line notes, lists, abbreviations, greetings, or non-English scripts).\n"
        "2. Mathematical, physics, and engineering notation (equations like 'A = B', 'y = 2x + 1', 'E = mc^2', fractions, integrals, matrices, Greek letters, inequalities, units).\n"
        "3. Chemistry formulas, reactions, and molecular sketches (e.g. 'H2O', '2H2 + O2 -> 2H2O').\n"
        "4. Hand-drawn 2D coordinate plots/curves (infer the mathematical expression if axes + curve are drawn).\n"
        "5. Diagrams, flowcharts, circuits, geometry figures with labels, Venn diagrams, or tables (transcribe all labels AND relationships).\n\n"
        "Return ONLY a single raw valid JSON object (no markdown fences) with these exact keys:\n"
        "{\n"
        '  "formula_text": "Concise exact primary transcription, equation, or diagram title (e.g. \'A = B\', \'y = x^2 - 4x + 3\', \'Photosynthesis Light Reaction\')",\n'
        '  "content_type": "One of: math_equation | handwritten_text | diagram | graph_plot | chemistry | table | mixed",\n'
        '  "transcription": "Complete verbatim multi-line transcription of all text, labels, and equations visible",\n'
        '  "latex": "Clean LaTeX string if math/chemistry/physics, otherwise null",\n'
        '  "plottable_expression": "If and ONLY if it can be plotted as y = f(x) in mathjs (e.g. \'x^2 - 4*x + 3\', \'sin(x)\', \'2*x + 1\'), provide the right-hand-side expression; otherwise null (do NOT invent a plot for non-numeric text like \'A = B\' or words)",\n'
        '  "summary": "1-2 clear sentences explaining what the human wrote or drew and its educational meaning",\n'
        '  "concepts": ["Up to 4 concise topic/concept keywords suitable for study or web search"],\n'
        '  "detected_language": "ISO code like \'en\', \'hi\', \'es\', or \'math\'"\n'
        "}"
    )

    user_content = (
        f"Mode: {mode}. Carefully inspect the whiteboard image and transcribe everything the human wrote or drew. "
        f"{telemetry_hint}"
    ).strip()

    req = AIRequest(
        messages=[AIMessage(role="user", content=user_content, image_base64=image_base64)],
        system_prompt=system_prompt + "\nWrite all string values as clean plain text without markdown asterisks (** or *).",
        temperature=0.0,
        max_tokens=2000,
        institution_id=tenant_id,
        image_base64=image_base64,
        disable_thinking=True
    )

    result_text = ""
    provider_used: Optional[str] = None
    try:
        async for chunk in orchestrator.generate_stream(req):
            if chunk.text:
                result_text += chunk.text
            if chunk.provider_name:
                provider_used = chunk.provider_name
    except Exception as e:
        logger.warning(f"Error during board vision analysis: {e}")

    parsed = _extract_json_object(result_text)
    if parsed and parsed.get("formula_text"):
        primary = _clean_plain_text(parsed.get("formula_text"))
        transcription = _clean_plain_text(parsed.get("transcription") or primary)
        plottable = parsed.get("plottable_expression")
        if isinstance(plottable, str):
            plottable = plottable.strip() or None
        else:
            plottable = None
        concepts_raw = parsed.get("concepts")
        concepts = [_clean_plain_text(c) for c in concepts_raw if _clean_plain_text(c)][:5] if isinstance(concepts_raw, list) else []
        return RecognizeFormulaResponse(
            formula_text=primary,
            content_type=str(parsed.get("content_type") or "handwritten_text"),
            transcription=transcription,
            latex=parsed.get("latex").strip() if isinstance(parsed.get("latex"), str) else None,
            plottable_expression=plottable,
            summary=_clean_plain_text(parsed.get("summary")) or None,
            concepts=concepts,
            detected_language=str(parsed.get("detected_language") or "en"),
            provider_used=provider_used,
        )

    cleaned_text = _clean_plain_text(result_text).strip('"').strip()
    if cleaned_text.startswith("{"):
        cleaned_text = ""

    if not cleaned_text or cleaned_text.lower() in ["none", "null", "undefined", "scribble", "scribbles", "random scribble"]:
        cleaned_text = heuristic_result or "Handwritten Notes"

    return RecognizeFormulaResponse(
        formula_text=cleaned_text,
        content_type="graph_plot" if heuristic_result else "handwritten_text",
        transcription=cleaned_text,
        plottable_expression=heuristic_result.replace("y =", "").strip() if heuristic_result else None,
        provider_used=provider_used,
    )


@router.post("/{session_id}/recognize-formula", response_model=RecognizeFormulaResponse)
async def recognize_formula(
    session_id: str,
    payload: RecognizeFormulaRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    started = time.time()
    orchestrator = AIOrchestrator()
    result = await _run_vision_ocr(
        orchestrator=orchestrator,
        tenant_id=tenant_id,
        image_base64=payload.image_base64,
        strokes_json=payload.strokes_json,
        mode=payload.mode or "auto",
    )
    latency_ms = max(1, int((time.time() - started) * 1000))
    prompt_toks = (256 if payload.image_base64 else 0) + estimate_tokens(payload.strokes_json or "") + 180
    comp_toks = estimate_tokens(result.transcription or result.formula_text) + estimate_tokens(result.summary)
    rec_teacher_email = _resolve_telemetry_teacher_email(token_payload)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="recognize_formula",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=(token_payload or {}).get("room_number") or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role"),
        provider_used=result.provider_used or "nvidia_nim",
        prompt_tokens=prompt_toks,
        completion_tokens=comp_toks,
        latency_ms=latency_ms,
        metadata={
            "session_id": session_id,
            "content_type": result.content_type,
            **({"room_number": (token_payload or {}).get("room_number")} if (token_payload or {}).get("room_number") else {}),
            **({"teacher_email": rec_teacher_email} if rec_teacher_email else {}),
        },
    )
    return result


_SAFE_MATH_FUNCS = {
    "sin": math.sin,
    "cos": math.cos,
    "tan": math.tan,
    "asin": math.asin,
    "acos": math.acos,
    "atan": math.atan,
    "sinh": math.sinh,
    "cosh": math.cosh,
    "tanh": math.tanh,
    "sqrt": math.sqrt,
    "abs": abs,
    "log": math.log,
    "log10": math.log10,
    "exp": math.exp,
    "floor": math.floor,
    "ceil": math.ceil,
}
_SAFE_MATH_CONSTS = {"pi": math.pi, "e": math.e}
_ALLOWED_BIN_OPS = {
    ast.Add: lambda a, b: a + b,
    ast.Sub: lambda a, b: a - b,
    ast.Mult: lambda a, b: a * b,
    ast.Div: lambda a, b: a / b,
    ast.Pow: lambda a, b: a ** b,
    ast.Mod: lambda a, b: a % b,
}


def _eval_math_ast(node: ast.AST, x_val: float) -> float:
    if isinstance(node, ast.Expression):
        return _eval_math_ast(node.body, x_val)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return float(node.value)
    if isinstance(node, ast.Name):
        ident = node.id.lower()
        if ident == "x":
            return float(x_val)
        if ident in _SAFE_MATH_CONSTS:
            return _SAFE_MATH_CONSTS[ident]
        raise ValueError(f"Unsupported identifier: {node.id}")
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
        val = _eval_math_ast(node.operand, x_val)
        return val if isinstance(node.op, ast.UAdd) else -val
    if isinstance(node, ast.BinOp) and type(node.op) in _ALLOWED_BIN_OPS:
        left = _eval_math_ast(node.left, x_val)
        right = _eval_math_ast(node.right, x_val)
        if isinstance(node.op, ast.Pow) and abs(right) > 100:
            raise ValueError("Exponent out of bounds")
        return float(_ALLOWED_BIN_OPS[type(node.op)](left, right))
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        fn = _SAFE_MATH_FUNCS.get(node.func.id.lower())
        if fn and len(node.args) == 1 and not node.keywords:
            return float(fn(_eval_math_ast(node.args[0], x_val)))
        raise ValueError(f"Unsupported function: {node.func.id}")
    raise ValueError("Unsupported math syntax")


def _prepare_plottable_expression(formula_text: str) -> str:
    raw = (formula_text or "").strip()
    if "=" in raw:
        parts = raw.split("=")
        lhs = parts[0].strip().lower()
        if lhs not in ("y", "f(x)", "g(x)", "h(x)"):
            raise ValueError("Equation must express y or f(x) in terms of x")
        raw = parts[-1].strip()
    # Normalize ^ power and implicit multiplication like 2x -> 2*x or 2(x+1) -> 2*(x+1)
    normalized = raw.replace("^", "**")
    normalized = re.sub(r"(\d)([a-zA-Z(])", r"\1*\2", normalized)
    normalized = re.sub(r"(\))(\d|[a-zA-Z(])", r"\1*\2", normalized)
    return normalized


@router.post("/{session_id}/plot", response_model=PlotResponse)
async def plot_formula(
    session_id: str,
    payload: PlotRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
):
    """Safely evaluate a mathematical expression f(x) over [-8, 8] and return chart-ready points."""
    try:
        expr = _prepare_plottable_expression(payload.formula_text)
        if not expr:
            raise HTTPException(status_code=400, detail="Formula text is required")
        parsed = ast.parse(expr, mode="eval")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except SyntaxError:
        raise HTTPException(status_code=400, detail="Invalid mathematical expression")

    labels: List[str] = []
    values: List[float] = []
    x = -8.0
    while x <= 8.0 + 1e-9:
        try:
            y_val = _eval_math_ast(parsed, x)
            if math.isfinite(y_val):
                labels.append(f"{x:g}")
                values.append(round(y_val, 4))
        except Exception:
            pass
        x += 0.5

    if len(values) < 2:
        raise HTTPException(status_code=400, detail="Expression did not produce enough finite points to plot")

    return PlotResponse(
        chart_type="line",
        labels=labels,
        series=[{"name": payload.formula_text.strip(), "data": values}],
    )

from app.rag.tavily_client import IsolatedTavilyClient

class CanvasWebSearchRequest(BaseModel):
    query: str
    image_base64: Optional[str] = None
    strokes_json: Optional[str] = None

class CanvasVisualizeRequest(BaseModel):
    text: str
    image_base64: Optional[str] = None
    strokes_json: Optional[str] = None

class CanvasGraphGenerateRequest(BaseModel):
    topic: str
    details: Optional[str] = None

@router.post("/web-search")
async def canvas_web_search(
    payload: CanvasWebSearchRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    orchestrator = AIOrchestrator()
    query = payload.query.strip()
    ocr_info: Optional[RecognizeFormulaResponse] = None

    if payload.image_base64:
        ocr_info = await _run_vision_ocr(
            orchestrator=orchestrator,
            tenant_id=tenant_id,
            image_base64=payload.image_base64,
            strokes_json=payload.strokes_json,
            mode="auto"
        )
        if ocr_info.formula_text and ocr_info.formula_text != "Handwritten Notes":
            query = ocr_info.formula_text
            if ocr_info.concepts and len(query) < 8:
                query = f"{query} ({', '.join(ocr_info.concepts[:2])})"

    if "scribble" in query.lower() or "random" in query.lower():
        return {
            "recognized_text": query,
            "title": "Handwritten Scribbles Detected",
            "summary": "The selected canvas strokes contain freehand scribble lines rather than structured search keywords.",
            "key_points": [
                "Detected freehand line scribbles",
                "Board inspection found no plain text query",
                "Write words or math to trigger grounded web search"
            ],
            "sources": [{"title": "EduOS Interactive Whiteboard Guidance", "url": "https://eduos.ai"}]
        }

    tavily = IsolatedTavilyClient()
    results = tavily.search_external_resources(query, max_results=3)

    ocr_context = ""
    if ocr_info:
        ocr_context = f"Handwriting transcription: '{ocr_info.transcription or ocr_info.formula_text}'. Type: {ocr_info.content_type}. Summary: {ocr_info.summary or ''}. "

    prompt = f"{ocr_context}Summarize web research for topic '{query}'. Web Results: {json.dumps(results)}"
    req = AIRequest(
        messages=[AIMessage(role="user", content=prompt)],
        system_prompt="You are an AI research assistant. Provide a structured research response with keys: 'title', 'summary', 'key_points' (list of 3 concise educational points), 'sources' (list of titles and URLs). Return ONLY raw valid JSON. Do NOT use markdown formatting like **, *, #, or backticks inside JSON strings.",
        temperature=0.2,
        max_tokens=1800,
        institution_id=tenant_id,
        disable_thinking=True
    )
    result_text = ""
    ws_provider = None
    ws_pt = 0
    ws_ct = 0
    ws_lat = None
    ws_started = time.time()
    async for chunk in orchestrator.generate_stream(req):
        result_text += chunk.text
        if chunk.provider_name:
            ws_provider = chunk.provider_name
        if chunk.prompt_tokens:
            ws_pt = max(ws_pt, chunk.prompt_tokens)
        if chunk.completion_tokens:
            ws_ct = max(ws_ct, chunk.completion_tokens)
        if chunk.latency_ms:
            ws_lat = chunk.latency_ms
    ws_teacher_email = _resolve_telemetry_teacher_email(token_payload)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="web_search",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=(token_payload or {}).get("room_number") or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role"),
        provider_used=ws_provider or "nvidia_nim",
        prompt_tokens=ws_pt or (estimate_tokens(prompt) + (256 if payload.image_base64 else 0)),
        completion_tokens=ws_ct or estimate_tokens(result_text),
        latency_ms=ws_lat or max(1, int((time.time() - ws_started) * 1000)),
        metadata={
            "query": query[:80],
            **({"room_number": (token_payload or {}).get("room_number")} if (token_payload or {}).get("room_number") else {}),
            **({"teacher_email": ws_teacher_email} if ws_teacher_email else {}),
        },
    )

    data = _extract_json_object(result_text) or {}
    data["title"] = _clean_plain_text(data.get("title")) or f"Web Research: {query}"
    data["summary"] = _clean_plain_text(data.get("summary")) or (
        _clean_plain_text(ocr_info.summary) if (ocr_info and ocr_info.summary) else f"Latest web research and educational insights for {query}."
    )
    kps = data.get("key_points")
    data["key_points"] = (
        [_clean_plain_text(pt) for pt in kps if _clean_plain_text(pt)][:4]
        if isinstance(kps, list) and kps
        else [
            f"Core mathematical & theoretical principles of {query}",
            "Academic applications & formal definitions",
            "Practical problem-solving & real-world examples"
        ]
    )
    data["recognized_text"] = _clean_plain_text(ocr_info.transcription if (ocr_info and ocr_info.transcription) else query)

    q_encoded = urllib.parse.quote(query)
    yt_search_url = f"https://www.youtube.com/results?search_query={urllib.parse.quote(query + ' tutorial explanation')}"

    verified_sources = []
    # Always include a high-priority YouTube Video Source
    verified_sources.append({
        "title": f"YouTube: {query} Video Explanation",
        "url": yt_search_url,
        "is_video": True
    })

    if results:
        for r in results:
            title = r.get("title") or f"{query} Reference"
            raw_url = r.get("url")
            url = raw_url if (raw_url and raw_url.startswith("http")) else f"https://www.google.com/search?q={urllib.parse.quote(query + ' ' + title)}"
            # Avoid duplicate if tavily already returned this youtube link
            if not any(s["url"] == url for s in verified_sources):
                verified_sources.append({"title": title, "url": url})
    else:
        verified_sources.extend([
            {"title": f"Wikipedia: {query}", "url": f"https://en.wikipedia.org/wiki/Special:Search?search={q_encoded}"},
            {"title": f"Mathway: {query} Graph Solver", "url": f"https://www.mathway.com/Graph"},
            {"title": f"Google Scholar: {query}", "url": f"https://scholar.google.com/scholar?q={q_encoded}"}
        ])

    data["sources"] = verified_sources
    return data

@router.post("/visualize")
async def canvas_visualize_concept(
    payload: CanvasVisualizeRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    raw_topic = payload.text.strip()
    topic = raw_topic

    # Strip any leaked prompt or boilerplate text
    if "transcribe" in topic.lower() or "canvas drawing" in topic.lower() or "here is an explanation" in topic.lower():
        if "for **" in topic and "**" in topic.split("for **")[1]:
            extracted = topic.split("for **")[1].split("**")[0].strip()
            topic = extracted if len(extracted) < 40 else "Whiteboard Concept"
        else:
            topic = "Whiteboard Notes"

    if len(topic) > 80:
        topic = topic[:70].strip()

    if "scribble" in topic.lower() or "random" in topic.lower():
        return {
            "concept_title": "Handwritten Scribble Analysis",
            "definition": "The canvas selection contains random freehand stroke lines and scribbles without recognized words.",
            "real_world_analogy": "Analogy: Think of scribbles like raw uncalibrated canvas ink waiting for structured notes or mathematical equations.",
            "components": [
                {"name": "Freehand Stroke", "role": "Raw vector stroke path"},
                {"name": "Geometry Parser", "role": "Analyzed stroke curvature and bounds"},
                {"name": "Board Vision", "role": "Verified non-text scribble pattern"}
            ]
        }

    orchestrator = AIOrchestrator()
    system_prompt = (
        "You are an expert AI teacher, multimodal whiteboard interpreter, and visual concept breakdown assistant.\n"
        "If an image is attached, FIRST read and understand every handwritten word, equation (e.g. 'A = B', 'y = x^2'), "
        "chemical formula, or drawn diagram in the image directly. Even simple equations like 'A = B' represent rich concepts "
        "(e.g. Mathematical Equality / Equivalence Relation / Variable Assignment).\n"
        "Return ONLY raw valid JSON with exactly these keys:\n"
        "- 'recognized_text': Exact transcription of what is written/drawn on the canvas\n"
        "- 'concept_title': Clean, specific title reflecting the exact content (e.g. 'Equality & Equivalence (A = B)' or 'Photosynthesis')\n"
        "- 'definition': 1-2 sentence crystal-clear, student-friendly explanation tailored to what was written/drawn\n"
        "- 'real_world_analogy': Memorable, intuitive real-world analogy starting with 'Analogy: ...'\n"
        "- 'components': List of exactly 3 structural components specific to this concept, each with:\n"
        "    - 'name': Component or phase title\n"
        "    - 'role': 1 clear sentence explaining its purpose\n"
        "Do NOT output markdown code blocks, backticks, **bold**, or *asterisks*. Return clean plain text inside raw valid JSON only."
    )

    if payload.image_base64:
        prompt = (
            f"Analyze the attached whiteboard image directly (hint text if any: '{topic}'). "
            "Read whatever the human wrote or drew and create a tailored student-friendly visual breakdown card."
        )
        req = AIRequest(
            messages=[AIMessage(role="user", content=prompt, image_base64=payload.image_base64)],
            system_prompt=system_prompt,
            temperature=0.2,
            max_tokens=2000,
            institution_id=tenant_id,
            image_base64=payload.image_base64,
            disable_thinking=True,
        )
    else:
        prompt = f"Analyze definition, practical intuition, and create a student-friendly visual breakdown card for: '{topic}'"
        req = AIRequest(
            messages=[AIMessage(role="user", content=prompt)],
            system_prompt=system_prompt,
            temperature=0.2,
            max_tokens=1600,
            institution_id=tenant_id,
            disable_thinking=True,
        )

    result_text = ""
    vis_provider = None
    vis_pt = 0
    vis_ct = 0
    vis_lat = None
    vis_started = time.time()
    async for chunk in orchestrator.generate_stream(req):
        result_text += chunk.text
        if chunk.provider_name:
            vis_provider = chunk.provider_name
        if chunk.prompt_tokens:
            vis_pt = max(vis_pt, chunk.prompt_tokens)
        if chunk.completion_tokens:
            vis_ct = max(vis_ct, chunk.completion_tokens)
        if chunk.latency_ms:
            vis_lat = chunk.latency_ms
    vis_teacher_email = _resolve_telemetry_teacher_email(token_payload)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="visualize",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=(token_payload or {}).get("room_number") or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role"),
        provider_used=vis_provider or "nvidia_nim",
        prompt_tokens=vis_pt or (estimate_tokens(prompt) + (256 if payload.image_base64 else 0)),
        completion_tokens=vis_ct or estimate_tokens(result_text),
        latency_ms=vis_lat or max(1, int((time.time() - vis_started) * 1000)),
        metadata={
            "topic": topic[:80],
            **({"room_number": (token_payload or {}).get("room_number")} if (token_payload or {}).get("room_number") else {}),
            **({"teacher_email": vis_teacher_email} if vis_teacher_email else {}),
        },
    )

    data = _extract_json_object(result_text) or {}
    components_raw = data.get("components")
    clean_components = []
    if isinstance(components_raw, list):
        for comp in components_raw:
            if isinstance(comp, dict) and (comp.get("name") or comp.get("role")):
                clean_components.append({
                    "name": _clean_plain_text(comp.get("name") or "Component"),
                    "role": _clean_plain_text(comp.get("role") or ""),
                })
    if not clean_components:
        clean_components = [
            {"name": f"{topic} Foundations", "role": "Core starting principles and definitions"},
            {"name": f"{topic} Mechanics", "role": "Primary operational workflow and interactions"},
            {"name": f"{topic} Practical Impact", "role": "Real-world application and key takeaways"},
        ]
    return {
        "recognized_text": _clean_plain_text(data.get("recognized_text")) or topic,
        "concept_title": _clean_plain_text(data.get("concept_title")) or topic,
        "definition": _clean_plain_text(data.get("definition")) or f"Core educational concept analysis for '{topic}'.",
        "real_world_analogy": _clean_plain_text(data.get("real_world_analogy")) or f"Analogy: Think of {topic} like a structured system connecting starting inputs to meaningful results.",
        "components": clean_components[:3],
    }

@router.post("/knowledge-graph")
async def generate_3d_knowledge_graph(
    payload: CanvasGraphGenerateRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    topic = payload.topic.strip()
    if not topic:
        raise HTTPException(status_code=400, detail="Subject or topic name is required")
    details = (payload.details or "").strip()
    orchestrator = AIOrchestrator()

    # 1. Query Tavily Search (non-blocking, bounded 4s timeout) for real web research context
    web_results = []
    try:
        tavily = IsolatedTavilyClient()
        search_q = f"{topic} {details}".strip() if details else topic
        web_results = await asyncio.wait_for(
            asyncio.to_thread(tavily.search_external_resources, search_q[:160], 4),
            timeout=4.0,
        )
    except Exception as e:
        logger.warning(f"Tavily web search notice for knowledge-graph: {e}")

    # 2. Instruct LLM to construct 100% topic-customized 3D nodes AND 5-phase sequential roadmap
    details_clause = f"\nSubject Details / Syllabus Focus: {details}\n" if details else "\n"
    prompt = (
        f"Generate a 3D knowledge graph and 5-phase milestone learning roadmap specifically tailored to subject/topic '{topic}'.{details_clause}"
        f"Web Research Context: {json.dumps(web_results)}\n\n"
        "Return ONLY raw valid JSON with keys:\n"
        "1. 'core_summary': High-level summary of '{topic}'.\n"
        "2. 'branches': Array of 4-5 domain branches for '{topic}'. Each object has:\n"
        "   - 'name': Branch name specific to '{topic}'.\n"
        "   - 'summary': Branch description.\n"
        "   - 'sub_nodes': Array of 2-3 sub-nodes, each with 'name', 'summary', and 'relation' (e.g. 'defines', 'derives', 'applies', 'optimizes', 'models').\n"
        "3. 'roadmap': Object with 'total_duration' (e.g. '6 Weeks') and 'phases' (Array of 4-5 phase objects specifically tailored to '{topic}').\n"
        "   Each phase object must have:\n"
        "   - 'id': e.g. 'phase-1'\n"
        "   - 'phase_number': int (1 to 5)\n"
        "   - 'title': Phase title customized for '{topic}' (e.g. 'Phase 1: Foundations & Prerequisites')\n"
        "   - 'duration': e.g. 'Weeks 1 - 2'\n"
        "   - 'status': e.g. 'Prerequisites', 'Core Mechanics', 'Advanced Concepts', 'Applications', 'Mastery'\n"
        "   - 'summary': Explanation of this phase for '{topic}'.\n"
        "   - 'key_topics': Array of 3-4 key sub-topics for this phase.\n"
        "   - 'milestone_project': Hands-on milestone project for this phase.\n"
        "   - 'sections': Array of 2 section objects, each with:\n"
        "     - 'id': e.g. 'sec-1-1'\n"
        "     - 'title': Section title\n"
        "     - 'type': 'recommended' or 'alternative'\n"
        "     - 'summary': Section summary\n"
        "     - 'sub_items': Array of 2-3 items with 'id', 'title', 'type' ('recommended'|'alternative'|'optional'), 'summary'.\n"
    )

    req = AIRequest(
        messages=[AIMessage(role="user", content=prompt)],
        system_prompt="You are a 3D Knowledge Graph architect and curriculum planner. Do NOT use generic machine learning placeholders unless topic is Machine Learning. Return ONLY valid JSON.",
        temperature=0.3,
        max_tokens=2800,
        institution_id=tenant_id
    )

    result_text = ""
    kg_provider = None
    kg_pt = 0
    kg_ct = 0
    kg_lat = None
    kg_started = time.time()
    async for chunk in orchestrator.generate_stream(req):
        result_text += chunk.text
        if chunk.provider_name:
            kg_provider = chunk.provider_name
        if chunk.prompt_tokens:
            kg_pt = max(kg_pt, chunk.prompt_tokens)
        if chunk.completion_tokens:
            kg_ct = max(kg_ct, chunk.completion_tokens)
        if chunk.latency_ms:
            kg_lat = chunk.latency_ms
    kg_teacher_email = _resolve_telemetry_teacher_email(token_payload)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="knowledge_graph",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=(token_payload or {}).get("room_number") or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role"),
        provider_used=kg_provider or "nvidia_nim",
        prompt_tokens=kg_pt or estimate_tokens(prompt),
        completion_tokens=kg_ct or estimate_tokens(result_text),
        latency_ms=kg_lat or max(1, int((time.time() - kg_started) * 1000)),
        metadata={
            "topic": topic[:80],
            **({"room_number": (token_payload or {}).get("room_number")} if (token_payload or {}).get("room_number") else {}),
            **({"teacher_email": kg_teacher_email} if kg_teacher_email else {}),
        },
    )

    raw_json = _extract_json_object(result_text)
    if not raw_json:
        logger.warning("Could not parse LLM JSON for knowledge graph; using structured topic fallback.")

    # Build 3D Nodes with Collision-Free Orbital Positioning Math
    nodes = []
    edges = []

    core_summary = raw_json.get("core_summary", f"Core structural breakdown and concepts of {topic}.") if raw_json else f"Core conceptual framework of {topic}."
    nodes.append({
        "id": "core-0",
        "label": topic,
        "type": "core",
        "summary": core_summary,
        "x": 0, "y": 0, "z": 0, "tier": 0
    })

    branches = raw_json.get("branches", []) if raw_json else []
    if not branches:
        lower_topic = topic.lower()
        if any(k in lower_topic for k in ("artificial intelligence", "deep learning", "machine learning", "neural")):
            branches = [
                {
                    "name": "Supervised & Unsupervised ML",
                    "summary": "Core learning paradigms using labeled and unlabeled datasets.",
                    "sub_nodes": [
                        {"name": "Regression & Classification", "summary": "Predictive modeling over continuous and discrete targets.", "relation": "models", "type": "math"},
                        {"name": "Clustering & PCA", "summary": "Discovering latent structure and dimensionality reduction.", "relation": "groups", "type": "component"},
                    ],
                },
                {
                    "name": "Neural Network Foundations",
                    "summary": "Perceptrons, multilayer networks, and non-linear activations.",
                    "sub_nodes": [
                        {"name": "Activation Functions (ReLU/GELU)", "summary": "Introducing non-linearity for expressive representations.", "relation": "activates", "type": "math"},
                        {"name": "Backpropagation & Chain Rule", "summary": "Efficiently propagating error gradients across layers.", "relation": "derives", "type": "math"},
                    ],
                },
                {
                    "name": "Deep Architectures",
                    "summary": "Specialized network topologies for vision, sequences, and language.",
                    "sub_nodes": [
                        {"name": "Convolutional Nets (CNNs)", "summary": "Spatial feature extraction with shared filter kernels.", "relation": "extracts", "type": "component"},
                        {"name": "Transformers & Attention", "summary": "Self-attention mechanisms for long-range context modeling.", "relation": "attends", "type": "component"},
                    ],
                },
                {
                    "name": "Optimization & Generalization",
                    "summary": "Training stability, loss landscapes, and preventing overfitting.",
                    "sub_nodes": [
                        {"name": "Adam & SGD Optimizers", "summary": "Iterative parameter updates along gradient estimates.", "relation": "optimizes", "type": "math"},
                        {"name": "Dropout & Regularization", "summary": "Constraining capacity to generalize to unseen data.", "relation": "regularizes", "type": "component"},
                    ],
                },
                {
                    "name": "Evaluation & Deployment",
                    "summary": "Measuring model quality and serving inference in production.",
                    "sub_nodes": [
                        {"name": "Precision, Recall & F1", "summary": "Quantitative metrics for model validation.", "relation": "evaluates", "type": "application"},
                        {"name": "Inference & Model Serving", "summary": "Deploying quantized/accelerated models at scale.", "relation": "deploys", "type": "application"},
                    ],
                },
            ]
        else:
            branches = [
                {
                    "name": "Core Foundations",
                    "summary": f"Foundational principles and definitions of {topic}.",
                    "sub_nodes": [
                        {"name": "Key Definitions & Axioms", "summary": f"Essential terminology and axioms in {topic}.", "relation": "defines", "type": "math"},
                        {"name": "Theoretical Model", "summary": f"Conceptual framework underlying {topic}.", "relation": "models", "type": "math"},
                    ],
                },
                {
                    "name": "Core Mechanics",
                    "summary": f"Primary mechanisms, workflows, and processes in {topic}.",
                    "sub_nodes": [
                        {"name": "Step-by-Step Workflow", "summary": f"How core operations execute in {topic}.", "relation": "executes", "type": "component"},
                        {"name": "Key Relationships", "summary": f"How inputs transform into outputs in {topic}.", "relation": "transforms", "type": "component"},
                    ],
                },
                {
                    "name": "Analysis & Optimization",
                    "summary": f"Methods for analyzing, tuning, and verifying {topic}.",
                    "sub_nodes": [
                        {"name": "Performance Trade-offs", "summary": f"Complexity, accuracy, and efficiency factors in {topic}.", "relation": "optimizes", "type": "math"},
                        {"name": "Edge Cases & Limits", "summary": f"Boundary conditions and common pitfalls in {topic}.", "relation": "validates", "type": "component"},
                    ],
                },
                {
                    "name": "Real-World Applications",
                    "summary": f"Practical deployment and case studies of {topic}.",
                    "sub_nodes": [
                        {"name": "Industry Use Cases", "summary": f"Where {topic} is applied in practice.", "relation": "applies", "type": "application"},
                        {"name": "Worked Case Study", "summary": f"End-to-end classroom example of {topic}.", "relation": "demonstrates", "type": "application"},
                    ],
                },
            ]

    import math as math_module
    radius1 = 230
    sub_offset = 140
    num_branches = min(len(branches), 5)

    for b_idx in range(num_branches):
        b = branches[b_idx]
        b_id = f"t1-{b_idx}"
        angle = (b_idx * 2 * math_module.pi) / num_branches
        bx = radius1 * math_module.cos(angle)
        by = (1 if b_idx % 2 == 0 else -1) * 90
        bz = radius1 * math_module.sin(angle)

        nodes.append({
            "id": b_id,
            "label": b.get("name", f"Branch {b_idx + 1}"),
            "type": "branch",
            "summary": b.get("summary", ""),
            "x": bx,
            "y": by,
            "z": bz,
            "tier": 1
        })
        edges.append({"from": "core-0", "to": b_id, "relation": "originates_from"})

        sub_nodes = b.get("sub_nodes", [])
        num_subs = min(len(sub_nodes), 3)
        for s_idx in range(num_subs):
            sn = sub_nodes[s_idx]
            s_id = f"t2-{b_idx}-{s_idx}"
            fan_angle = (s_idx - (num_subs - 1) / 2.0) * (math_module.pi / 5)
            sub_angle = angle + fan_angle
            sx = bx + sub_offset * math_module.cos(sub_angle)
            sy = by + ((s_idx - 1) * 85)
            sz = bz + sub_offset * math_module.sin(sub_angle)

            nodes.append({
                "id": s_id,
                "label": sn.get("name", f"Sub-node {s_idx + 1}"),
                "type": sn.get("type") or ("math" if s_idx % 2 == 0 else "component"),
                "summary": sn.get("summary", ""),
                "x": sx,
                "y": sy,
                "z": sz,
                "tier": 2
            })
            edges.append({"from": b_id, "to": s_id, "relation": sn.get("relation", "connects_to")})

    # Inter-branch mesh connections for 3D constellation
    if len(nodes) > 6:
        edges.append({"from": "t1-0", "to": "t1-2", "relation": "correlates_with"})
        edges.append({"from": "t1-1", "to": "t1-3", "relation": "deploys_to"})

    # Extract or build topic-specific roadmap
    roadmap = raw_json.get("roadmap") if (raw_json and isinstance(raw_json.get("roadmap"), dict)) else None
    if not roadmap or not roadmap.get("phases"):
        roadmap = {
            "total_duration": "6 Weeks",
            "phases": [
                {
                    "id": "phase-1",
                    "phase_number": 1,
                    "title": f"Phase 1: {topic} Foundations & Prerequisites",
                    "duration": "Weeks 1 - 2",
                    "status": "Prerequisites",
                    "summary": f"Master core definitions, principles, and foundational concepts of {topic}.",
                    "key_topics": [f"What is {topic}", f"{topic} Core Axioms", f"{topic} Environment Setup"],
                    "milestone_project": f"Build a foundational knowledge synthesis project for {topic}.",
                    "sections": [
                        {
                            "id": "sec-1-1",
                            "title": f"Introduction to {topic}",
                            "type": "recommended",
                            "summary": f"Fundamental intuition, history, and core problem statement of {topic}.",
                            "sub_items": [
                                {"id": f"item-1-1-1", "title": f"What is {topic}?", "type": "recommended", "summary": f"Core definition and objectives of {topic}."},
                                {"id": f"item-1-1-2", "title": f"{topic} Principles & Definitions", "type": "recommended", "summary": f"Primary terminology and mathematical assumptions of {topic}."},
                                {"id": f"item-1-1-3", "title": f"{topic} Setup & Tools", "type": "alternative", "summary": f"Setting up execution environment and analytical tools for {topic}."}
                            ]
                        },
                        {
                            "id": "sec-1-2",
                            "title": f"{topic} Mathematical & Theoretical Foundations",
                            "type": "recommended",
                            "summary": f"Essential theoretical axioms and mathematical formulations required for {topic}.",
                            "sub_items": [
                                {"id": f"item-1-2-1", "title": f"{topic} Axioms & Equations", "type": "recommended", "summary": f"Key equations and theoretical constraints of {topic}."},
                                {"id": f"item-1-2-2", "title": f"{topic} Representation Spaces", "type": "recommended", "summary": f"State spaces and vector representations in {topic}."}
                            ]
                        }
                    ]
                },
                {
                    "id": "phase-2",
                    "phase_number": 2,
                    "title": f"Phase 2: {topic} Core Architectural Mechanisms",
                    "duration": "Weeks 3 - 4",
                    "status": "Core Mechanics",
                    "summary": f"Deep dive into primary execution steps, algorithms, and operational workflows of {topic}.",
                    "key_topics": [f"{topic} Mechanics", f"{topic} Transformations", f"{topic} Optimization Rules"],
                    "milestone_project": f"Construct an execution pipeline and evaluate outcomes for {topic}.",
                    "sections": [
                        {
                            "id": "sec-2-1",
                            "title": f"{topic} Mechanisms & Execution",
                            "type": "recommended",
                            "summary": f"Core operational components and structural transformations in {topic}.",
                            "sub_items": [
                                {"id": f"item-2-1-1", "title": f"{topic} Transformation Functions", "type": "recommended", "summary": f"Applying core transformations and functions in {topic}."},
                                {"id": f"item-2-1-2", "title": f"{topic} State Normalization", "type": "recommended", "summary": f"Calibrating and normalizing state variables in {topic}."}
                            ]
                        },
                        {
                            "id": "sec-2-2",
                            "title": f"{topic} Optimization & Evaluation",
                            "type": "recommended",
                            "summary": f"Formulating loss metrics, error analysis, and optimization routines for {topic}.",
                            "sub_items": [
                                {"id": f"item-2-2-1", "title": f"{topic} Evaluation Metrics", "type": "recommended", "summary": f"Quantifying performance and discrepancy in {topic}."},
                                {"id": f"item-2-2-2", "title": f"{topic} Optimization Algorithms", "type": "recommended", "summary": f"Iterative optimization routines for {topic}."}
                            ]
                        }
                    ]
                },
                {
                    "id": "phase-3",
                    "phase_number": 3,
                    "title": f"Phase 3: Advanced {topic} Methodologies",
                    "duration": "Weeks 5 - 6",
                    "status": "Advanced Mastery",
                    "summary": f"Master advanced techniques, multi-layered coupling, and performance tuning for {topic}.",
                    "key_topics": [f"Advanced {topic}", f"{topic} Fine-Tuning", f"{topic} System Optimization"],
                    "milestone_project": f"Optimize {topic} performance on benchmark challenge problems.",
                    "sections": [
                        {
                            "id": "sec-3-1",
                            "title": f"Advanced {topic} Paradigms",
                            "type": "recommended",
                            "summary": f"Cutting-edge variations, deep coupling, and extended methodologies in {topic}.",
                            "sub_items": [
                                {"id": f"item-3-1-1", "title": f"Multi-scale {topic} Modeling", "type": "recommended", "summary": f"Hierarchical modeling and complex abstractions in {topic}."},
                                {"id": f"item-3-1-2", "title": f"{topic} Subspace Analysis", "type": "recommended", "summary": f"Decomposing complex behaviors into subspace components."}
                            ]
                        }
                    ]
                },
                {
                    "id": "phase-4",
                    "phase_number": 4,
                    "title": f"Phase 4: Real-World Applications & Deployment of {topic}",
                    "duration": "Production",
                    "status": "Deployment",
                    "summary": f"Deploy production inference pipelines, microservices, and practical applications of {topic}.",
                    "key_topics": [f"{topic} Deployment", f"{topic} API Integration", f"Production {topic}"],
                    "milestone_project": f"Deploy an interactive real-world application powered by {topic}.",
                    "sections": [
                        {
                            "id": "sec-4-1",
                            "title": f"{topic} Production Serving",
                            "type": "recommended",
                            "summary": f"Deploying, monitoring, and scaling {topic} in production environments.",
                            "sub_items": [
                                {"id": f"item-4-1-1", "title": f"{topic} High-Performance Serving", "type": "recommended", "summary": f"Optimizing throughput and latency for {topic}."},
                                {"id": f"item-4-1-2", "title": f"{topic} Microservice Architecture", "type": "recommended", "summary": f"Building scalable microservices around {topic}."}
                            ]
                        }
                    ]
                }
            ]
        }

    return {
        "topic": topic,
        "nodes": nodes,
        "edges": edges,
        "roadmap": roadmap
    }


class CanvasAskRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    role: str = "student"
    topic_name: Optional[str] = None
    image_base64: Optional[str] = None
    strokes_json: Optional[str] = None
    room_number: Optional[str] = None
    teacher_email: Optional[str] = None


class CanvasAskResponse(BaseModel):
    answer: str
    board_summary: Optional[str] = None
    key_points: List[str] = []
    follow_up_suggestions: List[str] = []
    plottable_expression: Optional[str] = None
    plot_title: Optional[str] = None
    analyzed_canvas: bool = False
    provider_used: Optional[str] = None


def _extract_board_text_context(strokes_json: Optional[str]) -> str:
    if not strokes_json:
        return ""
    try:
        items = json.loads(strokes_json)
        if not isinstance(items, list):
            return ""
    except Exception:
        return ""

    telemetry = _summarize_stroke_context(items)
    extracted_items: List[str] = []
    for item in items:
        obj_type = item.get("type")
        geom_raw = item.get("geometry_json")
        if not geom_raw:
            continue
        try:
            geom = json.loads(geom_raw)
        except Exception:
            continue
        if obj_type == "formula":
            title = geom.get("title") or geom.get("latex") or geom.get("text")
            summary = geom.get("summary")
            if title and summary:
                extracted_items.append(f"{title}: {summary}")
            elif title:
                extracted_items.append(str(title))
        elif obj_type == "text" and geom.get("text"):
            extracted_items.append(str(geom["text"]))

    parts = [p for p in [telemetry, ("Board notes: " + " | ".join(extracted_items[:8])) if extracted_items else ""] if p]
    return "\n".join(parts)


@router.post("/ask-about-canvas", response_model=CanvasAskResponse)
async def ask_about_canvas(
    payload: CanvasAskRequest,
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    """Analyze the current whiteboard canvas (image + vector/formula objects) and answer a student or teacher question."""
    tenant_id = (token_payload or {}).get("institution_id") or "demo-inst-001"
    orchestrator = AIOrchestrator()
    board_context = _extract_board_text_context(payload.strokes_json)
    has_canvas = bool(payload.image_base64 or board_context)
    role_label = "teacher preparing explanations" if payload.role == "teacher" else "student learning in class"

    system_prompt = (
        f"You are EduOS AI Assistant helping a {role_label}.\n"
        "Inspect the provided whiteboard image (if attached) and board telemetry carefully to understand any equations, diagrams, handwriting, or notes on the canvas, and answer or execute the user's instruction clearly and accurately.\n"
        "FORMATTING RULES: Write every text field in clean, natural plain text. NEVER use markdown formatting like **, *, #, or backticks (`). Use numbered lists (1., 2., 3.) or clean Unicode math symbols (like x², y², √x, π, ×, ÷) instead.\n"
        "Return ONLY a valid JSON object (no markdown fences) with these exact keys:\n"
        "{\n"
        '  "answer": "Clear, well-structured, concise step-by-step response in plain text addressing the user instruction in context of the board",\n'
        '  "board_summary": "1 short sentence describing what is currently on the whiteboard (or null if canvas is empty)",\n'
        '  "key_points": ["Up to 3 concise takeaway points"],\n'
        '  "follow_up_suggestions": ["Up to 3 short follow-up actions the user can tap next"],\n'
        '  "plottable_expression": "ONLY if the user asks to plot/graph a curve/function, provide a valid right-hand-side math expression of y = f(x) in mathjs syntax using variable x (e.g. \'x^2\', \'sin(x)\', \'2*x + 1\'); otherwise null",\n'
        '  "plot_title": "Short title for the plotted curve if plottable_expression is non-null (e.g. \'y = x² (Parabolic Graph)\'), otherwise null"\n'
        "}"
    )

    topic_line = f"Topic: {payload.topic_name}\n" if payload.topic_name else ""
    ctx_line = f"{board_context}\n" if board_context else "No vector objects detected on canvas.\n"
    user_prompt = f"{topic_line}{ctx_line}User Question: {payload.question.strip()}"

    req = AIRequest(
        messages=[AIMessage(role="user", content=user_prompt, image_base64=payload.image_base64)],
        system_prompt=system_prompt,
        temperature=0.25,
        max_tokens=2200,
        institution_id=tenant_id,
        image_base64=payload.image_base64,
        disable_thinking=True,
    )

    raw_text = ""
    provider_used: Optional[str] = None
    prompt_tokens = 0
    completion_tokens = 0
    latency_ms: Optional[int] = None
    started_at = time.time()
    try:
        async for chunk in orchestrator.generate_stream(req):
            if chunk.text:
                raw_text += chunk.text
            if chunk.provider_name:
                provider_used = chunk.provider_name
            if chunk.prompt_tokens:
                prompt_tokens = max(prompt_tokens, chunk.prompt_tokens)
            if chunk.completion_tokens:
                completion_tokens = max(completion_tokens, chunk.completion_tokens)
            if chunk.latency_ms:
                latency_ms = chunk.latency_ms
    except Exception as e:
        logger.warning(f"ask_about_canvas stream error: {e}")

    if latency_ms is None:
        latency_ms = max(1, int((time.time() - started_at) * 1000))
    if prompt_tokens == 0:
        prompt_tokens = estimate_tokens(system_prompt) + estimate_tokens(user_prompt) + (256 if payload.image_base64 else 0)
    if completion_tokens == 0:
        completion_tokens = estimate_tokens(raw_text) or 40

    ask_room = payload.room_number or (token_payload or {}).get("room_number")
    ask_teacher = _resolve_telemetry_teacher_email(token_payload, payload.teacher_email)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="ask_about_canvas",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=ask_room or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role") or payload.role,
        provider_used=provider_used or "nvidia_nim",
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        latency_ms=latency_ms,
        metadata={
            "analyzed_canvas": has_canvas,
            "topic_name": payload.topic_name,
            **({"room_number": ask_room} if ask_room else {}),
            **({"teacher_email": ask_teacher} if ask_teacher else {}),
        },
    )

    parsed = _extract_json_object(raw_text)
    if parsed and parsed.get("answer"):
        clean_answer = _clean_plain_text(parsed["answer"])
        # Trim an incomplete open parenthesis fragment if the LLM hit a hard token boundary
        if raw_text.count('"') % 2 == 1:
            clean_answer = re.sub(r"\s*\([^)]*$", "", clean_answer).strip()
        kps = parsed.get("key_points")
        fups = parsed.get("follow_up_suggestions")
        raw_expr = parsed.get("plottable_expression")
        plottable_expr = str(raw_expr).strip() if isinstance(raw_expr, str) and str(raw_expr).strip().lower() not in ("", "null", "none") else None
        raw_plot_title = parsed.get("plot_title")
        plot_title = _clean_plain_text(raw_plot_title) if isinstance(raw_plot_title, str) and str(raw_plot_title).strip().lower() not in ("", "null", "none") else None
        return CanvasAskResponse(
            answer=clean_answer,
            board_summary=_clean_plain_text(parsed.get("board_summary")) or None,
            key_points=[_clean_plain_text(x) for x in kps if _clean_plain_text(x)][:4] if isinstance(kps, list) else [],
            follow_up_suggestions=[_clean_plain_text(x) for x in fups if _clean_plain_text(x)][:3] if isinstance(fups, list) else [],
            plottable_expression=plottable_expr,
            plot_title=plot_title,
            analyzed_canvas=has_canvas,
            provider_used=provider_used,
        )

    cleaned = _clean_plain_text(raw_text)
    cleaned = re.sub(r'^\{\s*(?:"answer"\s*:\s*"?)?', "", cleaned).rstrip("}").strip()
    if not cleaned:
        cleaned = "I inspected the current topic and canvas. Please share a bit more detail or draw/write on the board so I can walk through it step by step."
    return CanvasAskResponse(
        answer=cleaned,
        board_summary="Canvas context analyzed" if has_canvas else None,
        key_points=[],
        follow_up_suggestions=["Explain step by step", "Give a simple example", "Practice question"],
        plottable_expression=None,
        plot_title=None,
        analyzed_canvas=has_canvas,
        provider_used=provider_used,
    )


class CanvasTelemetryHeartbeatRequest(BaseModel):
    topic_id: str = "dynamic-ai-scope"
    duration_seconds: int = Field(default=30, ge=1, le=3600)
    object_count: int = Field(default=0, ge=0)
    strokes_added: int = Field(default=0, ge=0)
    role: Optional[str] = None
    room_number: Optional[str] = None
    teacher_email: Optional[str] = None


@router.post("/telemetry-heartbeat")
async def record_canvas_heartbeat(
    payload: CanvasTelemetryHeartbeatRequest,
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    """Record active time spent and drawing activity on the whiteboard canvas."""
    tenant_id = (token_payload or {}).get("institution_id") or "demo-inst-001"
    user_id = (token_payload or {}).get("sub")
    room_num = payload.room_number or (token_payload or {}).get("room_number")
    teacher_email = _resolve_telemetry_teacher_email(token_payload, payload.teacher_email)
    user_name = room_num or (token_payload or {}).get("full_name")
    user_role = (token_payload or {}).get("role") or payload.role or "student"

    await record_telemetry_event(
        institution_id=tenant_id,
        category="canvas_activity",
        action="canvas_active_time",
        session=db,
        user_id=user_id,
        user_name=user_name,
        user_role=user_role,
        duration_seconds=payload.duration_seconds,
        metadata={
            "topic_id": payload.topic_id,
            "object_count": payload.object_count,
            "strokes_added": payload.strokes_added,
            **({"room_number": room_num} if room_num else {}),
            **({"teacher_email": teacher_email} if teacher_email else {}),
        },
    )
    return {"status": "recorded"}


class TeacherResourceRequest(BaseModel):
    topic: str
    details: Optional[str] = None
    audience: Optional[str] = "Undergraduate / High School Class"
    duration_minutes: int = Field(default=50, ge=10, le=180)


class PptSlideSchema(BaseModel):
    title: str
    bullets: List[str] = []
    speaker_notes: Optional[str] = None


class GeneratePptRequest(BaseModel):
    topic: str
    details: Optional[str] = None
    subtitle: Optional[str] = None
    slide_count: int = Field(default=6, ge=3, le=12)
    slides: Optional[List[PptSlideSchema]] = None


class FetchImagesRequest(BaseModel):
    query: str
    details: Optional[str] = None
    max_results: int = Field(default=6, ge=1, le=10)


@router.post("/teacher-resources")
async def generate_teacher_resources(
    payload: TeacherResourceRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    """Generate structured lecture notes, worked examples, board summary & quiz questions for teachers."""
    topic = payload.topic.strip()
    if not topic:
        raise HTTPException(status_code=400, detail="Topic is required")
    details = (payload.details or "").strip()

    orchestrator = AIOrchestrator()
    details_clause = f"\nFocus / Syllabus Details: {details}\n" if details else "\n"
    prompt = (
        f"Prepare ready-to-teach classroom material for a {payload.duration_minutes}-minute lecture on '{topic}' "
        f"(audience: {payload.audience}).{details_clause}"
        "Return ONLY raw valid JSON with exactly these keys:\n"
        "- 'title': Clear lecture title\n"
        "- 'overview': 2-3 sentence teacher introduction\n"
        "- 'learning_objectives': Array of 3-4 concise measurable objectives\n"
        "- 'key_concepts': Array of 3-5 objects, each with 'term' and 'explanation'\n"
        "- 'worked_example': Object with 'problem' and 'solution_steps' (array of 3-4 clear steps)\n"
        "- 'board_summary': Array of 4-5 concise bullet points ideal to put on a whiteboard\n"
        "- 'quiz_questions': Array of 3 objects, each with 'question' and 'answer'\n"
    )

    started = time.time()
    result_text = ""
    provider_used = None
    pt, ct, lat = 0, 0, 0
    async for chunk in orchestrator.generate_stream(
        AIRequest(
            messages=[AIMessage(role="user", content=prompt)],
            system_prompt="You are an expert curriculum designer helping teachers prepare structured classroom lessons. Return ONLY raw valid JSON.",
            institution_id=tenant_id,
            temperature=0.35,
            max_tokens=1600,
        )
    ):
        result_text += chunk.text
        if chunk.provider_name:
            provider_used = chunk.provider_name
        if chunk.prompt_tokens:
            pt = max(pt, chunk.prompt_tokens)
        if chunk.completion_tokens:
            ct = max(ct, chunk.completion_tokens)
        if chunk.latency_ms:
            lat = chunk.latency_ms

    teacher_email = _resolve_telemetry_teacher_email(token_payload)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="teacher_resources",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=(token_payload or {}).get("room_number") or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role"),
        provider_used=provider_used or "nvidia_nim",
        prompt_tokens=pt or estimate_tokens(prompt),
        completion_tokens=ct or estimate_tokens(result_text),
        latency_ms=lat or max(1, int((time.time() - started) * 1000)),
        metadata={
            "topic": topic[:80],
            **({"room_number": (token_payload or {}).get("room_number")} if (token_payload or {}).get("room_number") else {}),
            **({"teacher_email": teacher_email} if teacher_email else {}),
        },
    )

    data = _extract_json_object(result_text) or {
        "title": f"Lecture Notes: {topic}",
        "overview": f"Structured {payload.duration_minutes}-minute classroom teaching guide covering core theory, examples, and active recall for {topic}.",
        "learning_objectives": [
            f"Define the core principles and motivation behind {topic}.",
            f"Walk through a step-by-step classroom example of {topic}.",
            f"Apply {topic} concepts to solve real-world problems.",
        ],
        "key_concepts": [
            {"term": f"{topic} Foundations", "explanation": f"Core definitions, notation, and building blocks of {topic}."},
            {"term": "Mechanism & Workflow", "explanation": f"How components interact step-by-step inside {topic}."},
            {"term": "Practical Applications", "explanation": f"Where {topic} is used in industry and research."},
        ],
        "worked_example": {
            "problem": f"Demonstrate a foundational classroom problem illustrating {topic}.",
            "solution_steps": [
                "Identify the given parameters and assumptions.",
                f"Apply the primary {topic} principle or formula.",
                "Verify the final result and interpret its meaning.",
            ],
        },
        "board_summary": [
            f"{topic}: Core definition & purpose",
            "Key components & workflow",
            "Worked classroom example",
            "Common pitfalls & takeaways",
        ],
        "quiz_questions": [
            {"question": f"What problem does {topic} solve?", "answer": f"It provides a structured framework for modeling and solving problems in {topic}."},
            {"question": f"Name two key components of {topic}.", "answer": "Core representation/inputs and the transformation/evaluation mechanism."},
            {"question": f"Give one real-world application of {topic}.", "answer": f"Used in modern engineering and applied systems involving {topic}."},
        ],
    }
    data["provider_used"] = provider_used
    return data


@router.post("/ppt-outline")
async def generate_ppt_outline(
    payload: GeneratePptRequest,
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    """Generate an editable multi-slide presentation outline for a classroom topic."""
    topic = payload.topic.strip()
    if not topic:
        raise HTTPException(status_code=400, detail="Topic is required")
    details = (payload.details or "").strip()

    orchestrator = AIOrchestrator()
    details_clause = f"\nFocus / Syllabus Details: {details}\n" if details else "\n"
    prompt = (
        f"Create a {payload.slide_count}-slide classroom teaching presentation outline on '{topic}'.{details_clause}"
        "Return ONLY raw valid JSON with:\n"
        "- 'title': Deck title\n"
        "- 'subtitle': Short subtitle (e.g. 'Classroom Lecture Deck')\n"
        f"- 'slides': Array of {payload.slide_count} objects, each with 'title', 'bullets' (3-5 concise points), and 'speaker_notes' (1-2 sentences for the teacher).\n"
    )

    started = time.time()
    result_text = ""
    provider_used = None
    pt, ct, lat = 0, 0, 0
    async for chunk in orchestrator.generate_stream(
        AIRequest(
            messages=[AIMessage(role="user", content=prompt)],
            system_prompt="You are an expert educator creating clean, scannable presentation slides. Return ONLY raw valid JSON.",
            institution_id=tenant_id,
            temperature=0.35,
            max_tokens=1500,
        )
    ):
        result_text += chunk.text
        if chunk.provider_name:
            provider_used = chunk.provider_name
        if chunk.prompt_tokens:
            pt = max(pt, chunk.prompt_tokens)
        if chunk.completion_tokens:
            ct = max(ct, chunk.completion_tokens)
        if chunk.latency_ms:
            lat = chunk.latency_ms

    teacher_email = _resolve_telemetry_teacher_email(token_payload)
    await record_telemetry_event(
        institution_id=tenant_id,
        category="ai_canvas",
        action="ppt_outline",
        session=db,
        user_id=(token_payload or {}).get("sub"),
        user_name=(token_payload or {}).get("room_number") or (token_payload or {}).get("full_name"),
        user_role=(token_payload or {}).get("role"),
        provider_used=provider_used or "nvidia_nim",
        prompt_tokens=pt or estimate_tokens(prompt),
        completion_tokens=ct or estimate_tokens(result_text),
        latency_ms=lat or max(1, int((time.time() - started) * 1000)),
        metadata={
            "topic": topic[:80],
            **({"room_number": (token_payload or {}).get("room_number")} if (token_payload or {}).get("room_number") else {}),
            **({"teacher_email": teacher_email} if teacher_email else {}),
        },
    )

    parsed = _extract_json_object(result_text)
    if not parsed or not isinstance(parsed.get("slides"), list) or not parsed["slides"]:
        parsed = {
            "title": topic,
            "subtitle": payload.subtitle or "EduOS Classroom Lecture Deck",
            "slides": [
                {"title": f"Introduction to {topic}", "bullets": [f"What is {topic}?", "Why it matters today", "Lecture roadmap"], "speaker_notes": f"Introduce {topic} with a quick motivating question."},
                {"title": "Learning Objectives", "bullets": ["Understand core principles", "Analyze key components", "Solve a practical example"], "speaker_notes": "Set clear expectations for the class."},
                {"title": "Core Architecture & Mechanics", "bullets": ["Primary building blocks", "Step-by-step data or concept flow", "Key relationships"], "speaker_notes": "Walk through the diagram on the whiteboard."},
                {"title": "Worked Classroom Example", "bullets": ["Problem statement", "Step-by-step derivation", "Result interpretation"], "speaker_notes": "Ask students to predict the next step before revealing."},
                {"title": "Real-World Applications", "bullets": ["Industry use cases", "Strengths and limitations", "Current trends"], "speaker_notes": "Connect theory to practical systems."},
                {"title": "Summary & Quick Quiz", "bullets": ["Key takeaways", "Practice check-in question", "Next lecture preview"], "speaker_notes": "Wrap up and open the floor for Q&A."},
            ][: payload.slide_count],
        }
    parsed["provider_used"] = provider_used
    return parsed


@router.post("/generate-ppt")
async def download_generated_ppt(
    payload: GeneratePptRequest,
):
    """Build and stream a downloadable .pptx PowerPoint deck from provided or default slides."""
    from app.features.canvas.pptx_builder import build_pptx_bytes

    topic = payload.topic.strip() or "EduOS Lecture"
    slides_dicts = [
        {"title": s.title, "bullets": s.bullets, "speaker_notes": s.speaker_notes}
        for s in (payload.slides or [])
    ]
    if not slides_dicts:
        slides_dicts = [
            {"title": f"Introduction to {topic}", "bullets": [f"Overview of {topic}", "Learning objectives", "Key concepts"]},
            {"title": "Core Concepts", "bullets": ["Fundamental principles", "Worked example", "Summary & takeaways"]},
        ]

    pptx_bytes = build_pptx_bytes(
        deck_title=topic,
        subtitle=payload.subtitle or "EduOS — Teacher Resource Studio",
        slides=slides_dicts,
    )
    safe_filename = re.sub(r"[^a-zA-Z0-9_-]+", "_", topic).strip("_")[:50] or "EduOS_Lecture"
    return Response(
        content=pptx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
        headers={"Content-Disposition": f'attachment; filename="{safe_filename}.pptx"'},
    )


@router.post("/fetch-images")
async def fetch_topic_images_and_refs(
    payload: FetchImagesRequest,
    tenant_id: str = Depends(require_tenant_context),
):
    """Fetch topic images and educational references via Tavily for classroom slides and whiteboard."""
    query = payload.query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="Query is required")
    details = (payload.details or "").strip()
    search_q = f"{query} {details}".strip()[:160] if details else query

    tavily = IsolatedTavilyClient()
    result = await asyncio.to_thread(tavily.search_images_and_resources, search_q, payload.max_results)
    return {
        "query": query,
        "images": result.get("images", []),
        "resources": result.get("resources", []),
    }
