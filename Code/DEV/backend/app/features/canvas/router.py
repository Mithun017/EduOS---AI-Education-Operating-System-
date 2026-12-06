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
from typing import List, Optional, Dict, Any, Tuple
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, status, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, delete
from sqlalchemy.exc import IntegrityError

from app.db.session import get_db
from app.db.models import CanvasSession, CanvasObject, SavedCanvasHistory, UserRole
from app.core.security import get_current_token_payload, get_active_teacher_from_payload
from app.core.tenant import require_tenant_context
from app.ai.orchestrator import AIOrchestrator, AIRequest, AIMessage
from app.features.admin.telemetry import estimate_tokens, record_telemetry_event

from pydantic import BaseModel, ConfigDict, Field

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/canvas", tags=["Canvas & Drawing System"])

_canvas_save_locks: Dict[str, asyncio.Lock] = {}


def _get_canvas_save_lock(session_id: str) -> asyncio.Lock:
    lock = _canvas_save_locks.get(session_id)
    if lock is None:
        lock = asyncio.Lock()
        _canvas_save_locks[session_id] = lock
    return lock


def _scoped_canvas_object_id(session_id: str, obj_id: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_OID, f"{session_id}:{obj_id}"))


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


class SavedCanvasHistoryCreate(BaseModel):
    id: Optional[str] = None
    title: str
    topic_id: Optional[str] = None
    objects: List[Dict[str, Any]] = []


class SavedCanvasHistoryItem(BaseModel):
    id: str
    title: str
    topic_id: Optional[str] = None
    timestamp: str
    objects: List[Dict[str, Any]] = []
    objectCount: int = 0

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

@router.get("/history", response_model=List[SavedCanvasHistoryItem])
async def list_saved_canvas_history(
    db: AsyncSession = Depends(get_db),
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
):
    user_id = str(token_payload.get("sub") or "user-demo-001")
    rows = (
        await db.execute(
            select(SavedCanvasHistory)
            .where(
                SavedCanvasHistory.institution_id == tenant_id,
                SavedCanvasHistory.owner_user_id == user_id,
            )
            .order_by(SavedCanvasHistory.created_at.desc())
            .limit(100)
        )
    ).scalars().all()

    items: List[SavedCanvasHistoryItem] = []
    for r in rows:
        try:
            objs = json.loads(r.objects_json or "[]")
            if not isinstance(objs, list):
                objs = []
        except Exception:
            objs = []
        created = r.created_at or datetime.now(timezone.utc)
        ts_label = created.strftime("%b %d %I:%M %p").replace(" 0", " ")
        items.append(
            SavedCanvasHistoryItem(
                id=r.id,
                title=r.title,
                topic_id=r.topic_id,
                timestamp=ts_label,
                objects=objs,
                objectCount=int(r.object_count or len(objs)),
            )
        )
    return items


@router.post("/history", response_model=SavedCanvasHistoryItem, status_code=status.HTTP_201_CREATED)
async def create_saved_canvas_history(
    payload: SavedCanvasHistoryCreate,
    db: AsyncSession = Depends(get_db),
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
):
    user_id = str(token_payload.get("sub") or "user-demo-001")
    clean_title = (payload.title or "").strip() or "Whiteboard Session"
    note_id = (payload.id or "").strip() or f"canvas-{uuid.uuid4().hex[:12]}"
    objs = payload.objects or []

    existing = (
        await db.execute(
            select(SavedCanvasHistory).where(
                SavedCanvasHistory.id == note_id,
                SavedCanvasHistory.institution_id == tenant_id,
                SavedCanvasHistory.owner_user_id == user_id,
            )
        )
    ).scalar_one_or_none()
    if existing:
        existing.title = clean_title
        existing.topic_id = payload.topic_id
        existing.objects_json = json.dumps(objs)
        existing.object_count = len(objs)
        row = existing
    else:
        owner_conflict = (
            await db.execute(
                select(SavedCanvasHistory.id).where(SavedCanvasHistory.id == note_id)
            )
        ).scalar_one_or_none()
        if owner_conflict:
            note_id = f"canvas-{uuid.uuid4().hex[:12]}"
        row = SavedCanvasHistory(
            id=note_id,
            institution_id=tenant_id,
            owner_user_id=user_id,
            topic_id=payload.topic_id,
            title=clean_title,
            objects_json=json.dumps(objs),
            object_count=len(objs),
        )
        db.add(row)

    await db.commit()
    await db.refresh(row)
    created = row.created_at or datetime.now(timezone.utc)
    ts_label = created.strftime("%b %d %I:%M %p").replace(" 0", " ")
    return SavedCanvasHistoryItem(
        id=row.id,
        title=row.title,
        topic_id=row.topic_id,
        timestamp=ts_label,
        objects=objs,
        objectCount=row.object_count,
    )


@router.delete("/history/{note_id}", status_code=status.HTTP_200_OK)
async def delete_saved_canvas_history(
    note_id: str,
    db: AsyncSession = Depends(get_db),
    tenant_id: str = Depends(require_tenant_context),
    token_payload: dict = Depends(get_current_token_payload),
):
    user_id = str(token_payload.get("sub") or "user-demo-001")
    row = (
        await db.execute(
            select(SavedCanvasHistory).where(
                SavedCanvasHistory.id == note_id,
                SavedCanvasHistory.institution_id == tenant_id,
                SavedCanvasHistory.owner_user_id == user_id,
            )
        )
    ).scalar_one_or_none()
    if row:
        await db.delete(row)
        await db.commit()
    return {"status": "deleted", "id": note_id}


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
    async with _get_canvas_save_lock(session_id):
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

        # Fetch existing objects for this session
        existing_query = select(CanvasObject).where(CanvasObject.canvas_session_id == session_id)
        existing_result = await db.execute(existing_query)
        existing_map = {o.id: o for o in existing_result.scalars().all()}

        # Resolve per-object DB primary key safely so IDs borrowed from another session/localStorage
        # never fail with UniqueViolationError on canvas_objects_pkey.
        candidate_new_ids: list[str] = []
        pre_resolved: dict[str, str] = {}
        for obj_id in unique_payload_objects:
            if obj_id in existing_map:
                pre_resolved[obj_id] = obj_id
            else:
                scoped_id = _scoped_canvas_object_id(session_id, obj_id)
                if scoped_id in existing_map:
                    pre_resolved[obj_id] = scoped_id
                else:
                    candidate_new_ids.append(obj_id)

        conflicting_ids: set[str] = set()
        if candidate_new_ids:
            conf_res = await db.execute(
                select(CanvasObject.id).where(
                    CanvasObject.id.in_(candidate_new_ids),
                    CanvasObject.canvas_session_id != session_id,
                )
            )
            conflicting_ids = set(conf_res.scalars().all())

        resolved_entries: list[tuple[str, Any]] = []
        target_db_ids: set[str] = set()
        for obj_id, obj_data in unique_payload_objects.items():
            db_id = pre_resolved.get(obj_id)
            if not db_id:
                db_id = _scoped_canvas_object_id(session_id, obj_id) if obj_id in conflicting_ids else obj_id
            while db_id in target_db_ids:
                db_id = _scoped_canvas_object_id(session_id, f"{db_id}:{len(target_db_ids)}")
            target_db_ids.add(db_id)
            resolved_entries.append((db_id, obj_data))

        # Remove objects no longer in payload
        for oid, obj in list(existing_map.items()):
            if oid not in target_db_ids:
                await db.delete(obj)

        # Upsert objects safely
        for db_id, obj_data in resolved_entries:
            if db_id in existing_map:
                o = existing_map[db_id]
                o.type = obj_data.type
                o.geometry_json = obj_data.geometry_json
                o.style_json = obj_data.style_json
                o.recognized_as = obj_data.recognized_as
                o.order_index = obj_data.order_index
            else:
                o = CanvasObject(
                    id=db_id,
                    canvas_session_id=session_id,
                    type=obj_data.type,
                    geometry_json=obj_data.geometry_json,
                    style_json=obj_data.style_json,
                    recognized_as=obj_data.recognized_as,
                    order_index=obj_data.order_index
                )
                db.add(o)
                existing_map[db_id] = o

        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()
            # Fallback: clear only this session's objects and re-check cross-session PK conflicts
            await db.execute(delete(CanvasObject).where(CanvasObject.canvas_session_id == session_id))
            all_ids = [db_id for db_id, _ in resolved_entries]
            taken_ids: set[str] = set()
            if all_ids:
                taken_res = await db.execute(select(CanvasObject.id).where(CanvasObject.id.in_(all_ids)))
                taken_ids = set(taken_res.scalars().all())
            used_fallback_ids: set[str] = set()
            for db_id, obj_data in resolved_entries:
                final_id = _scoped_canvas_object_id(session_id, db_id) if db_id in taken_ids else db_id
                while final_id in used_fallback_ids or final_id in taken_ids:
                    final_id = _scoped_canvas_object_id(session_id, f"{final_id}:retry")
                used_fallback_ids.add(final_id)
                db.add(
                    CanvasObject(
                        id=final_id,
                        canvas_session_id=session_id,
                        type=obj_data.type,
                        geometry_json=obj_data.geometry_json,
                        style_json=obj_data.style_json,
                        recognized_as=obj_data.recognized_as,
                        order_index=obj_data.order_index
                    )
                )
            await db.commit()

        return {"status": "success", "saved_count": len(resolved_entries)}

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
        "2. Mathematical, physics, and engineering notation (equations like 'A = B', 'y = 2x + 1', 'E = mc^2', fractions, definite/indefinite integrals, summations, limits, matrices, Greek letters, inequalities, units).\n"
        "3. MICRO-STROKE & LIMIT PRECISION (CRITICAL): Scan closely above, below, top-right, and bottom-left of EVERY symbol for small handwritten strokes! Specifically:\n"
        "   - Integral limits: inspect bottom-left/below AND top-right/above of '∫'. If there is a lower limit (like '0') and upper limit (like '1'), you MUST include BOTH bounds (e.g. '∫₀¹ x dx', transcription '∫ from 0 to 1 of x dx', latex '\\\\int_{0}^{1} x \\\\, dx') — NEVER drop bounds and misread a definite integral as indefinite!\n"
        "   - Summation/product/limit bounds (∑_{i=0}^n, lim_{x->0}), superscript exponents (x², e^-x), subscripts (a₁, x₀), prime marks (f'(x)), minus signs (-), and decimal dots.\n"
        "4. Chemistry formulas, reactions, and molecular sketches (e.g. 'H2O', '2H2 + O2 -> 2H2O').\n"
        "5. Hand-drawn 2D coordinate plots/curves (infer the mathematical expression if axes + curve are drawn).\n"
        "6. Diagrams, flowcharts, circuits, geometry figures with labels, Venn diagrams, or tables (transcribe all labels AND relationships).\n\n"
        "Return ONLY a single raw valid JSON object (no markdown fences) with these exact keys:\n"
        "{\n"
        '  "formula_text": "Concise exact primary transcription with ALL limits/exponents/subscripts preserved (e.g. \'∫₀¹ x dx\', \'A = B\', \'y = x^2 - 4x + 3\')",\n'
        '  "content_type": "One of: math_equation | handwritten_text | diagram | graph_plot | chemistry | table | mixed",\n'
        '  "transcription": "Complete verbatim multi-line transcription of all text, bounds, limits, labels, and equations visible",\n'
        '  "latex": "Clean LaTeX string if math/chemistry/physics (including \\\\int_{a}^{b} bounds if present), otherwise null",\n'
        '  "plottable_expression": "If and ONLY if it can be plotted as y = f(x) or z = f(x,y) in mathjs (e.g. \'x^2 - 4*x + 3\', \'sin(x)\', \'x^2 + y^2\'; for ∫_0^1 x dx use integrand \'x\'), provide the expression; otherwise null (do NOT invent a plot for non-numeric text like \'A = B\' or words)",\n'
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


def _eval_math_ast(node: ast.AST, x_val: float, y_val: float = 0.0) -> float:
    if isinstance(node, ast.Expression):
        return _eval_math_ast(node.body, x_val, y_val)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return float(node.value)
    if isinstance(node, ast.Name):
        ident = node.id.lower()
        if ident == "x":
            return float(x_val)
        if ident == "y":
            return float(y_val)
        if ident in _SAFE_MATH_CONSTS:
            return _SAFE_MATH_CONSTS[ident]
        raise ValueError(f"Unsupported identifier: {node.id}")
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
        val = _eval_math_ast(node.operand, x_val, y_val)
        return val if isinstance(node.op, ast.UAdd) else -val
    if isinstance(node, ast.BinOp) and type(node.op) in _ALLOWED_BIN_OPS:
        left = _eval_math_ast(node.left, x_val, y_val)
        right = _eval_math_ast(node.right, x_val, y_val)
        if isinstance(node.op, ast.Pow) and abs(right) > 100:
            raise ValueError("Exponent out of bounds")
        return float(_ALLOWED_BIN_OPS[type(node.op)](left, right))
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        fn = _SAFE_MATH_FUNCS.get(node.func.id.lower())
        if fn and len(node.args) == 1 and not node.keywords:
            return float(fn(_eval_math_ast(node.args[0], x_val, y_val)))
        raise ValueError(f"Unsupported function: {node.func.id}")
    raise ValueError("Unsupported math syntax")


def _prepare_plottable_expression(formula_text: str) -> str:
    raw = (formula_text or "").strip()
    if "=" in raw:
        parts = raw.split("=")
        lhs = parts[0].strip().lower()
        if lhs not in ("y", "z", "f(x)", "g(x)", "h(x)", "f(x,y)", "f(x, y)"):
            raise ValueError("Equation must express y, z, or f(x) in terms of x (or x, y)")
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
        "- 'definition': 1-2 sentence crystal-clear, intuitive explanation tailored to what was written/drawn\n"
        "- 'real_world_analogy': Memorable, intuitive real-world analogy starting with 'Analogy: ...'\n"
        "- 'components': List of exactly 3 structural components specific to this concept, each with:\n"
        "    - 'name': Component or phase title\n"
        "    - 'role': 1 clear sentence explaining its purpose\n"
        "Do NOT output markdown code blocks, backticks, **bold**, or *asterisks*. Return clean plain text inside raw valid JSON only."
    )

    if payload.image_base64:
        prompt = (
            f"Analyze the attached whiteboard image directly (hint text if any: '{topic}'). "
            "Read whatever the human wrote or drew and create a tailored, easy-to-understand visual breakdown card."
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
        prompt = f"Analyze definition, practical intuition, and create a clear visual breakdown card for: '{topic}'"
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
    drawing_elements: List[Dict[str, Any]] = []
    drawing_title: Optional[str] = None
    analyzed_canvas: bool = False
    provider_used: Optional[str] = None


_TRUTH_OPS: Dict[str, Tuple[str, str]] = {
    "AND": ("C = A · B (A ∧ B)", "Outputs 1 only when all inputs are 1"),
    "OR": ("C = A + B (A ∨ B)", "Outputs 1 when at least one input is 1"),
    "NOT": ("Y = A̅ (¬A)", "Inverts the input signal"),
    "NAND": ("C = (A · B)̅", "Outputs 0 only when all inputs are 1"),
    "NOR": ("C = (A + B)̅", "Outputs 1 only when all inputs are 0"),
    "XOR": ("C = A ⊕ B", "Outputs 1 when inputs differ"),
    "XNOR": ("C = (A ⊕ B)̅", "Outputs 1 when inputs are equal"),
}


def _gate_truth_rows(gate: str) -> List[List[str]]:
    if gate == "NOT":
        return [["0", "1"], ["1", "0"]]
    fn_map = {
        "AND": lambda a, b: a & b,
        "OR": lambda a, b: a | b,
        "NAND": lambda a, b: 1 - (a & b),
        "NOR": lambda a, b: 1 - (a | b),
        "XOR": lambda a, b: a ^ b,
        "XNOR": lambda a, b: 1 - (a ^ b),
    }
    fn = fn_map.get(gate, fn_map["AND"])
    rows: List[List[str]] = []
    for a in (0, 1):
        for b in (0, 1):
            rows.append([str(a), str(b), str(fn(a, b))])
    return rows


def _is_logic_gate_draw_request(question: str, board_summary: str, answer: str, board_context: str) -> bool:
    q = question.lower()
    combined = f"{q} {board_summary.lower()} {answer.lower()} {board_context.lower()}"
    explicit_draw = any(k in q for k in ("draw", "create", "make", "build", "diagram", "circuit", "gate", "sketch", "design", "show"))
    gate_terms = any(k in q for k in ("logic gate", "and gate", "or gate", "not gate", "nand", "nor gate", "xor", "xnor", "half adder", "full adder", "circuit"))
    board_truth_table = ("truth table" in combined or "^" in combined or "∧" in combined) and ("gate" in q or "circuit" in q)
    return gate_terms or (explicit_draw and board_truth_table)


def _infer_gate_types(question: str, board_summary: str, answer: str, board_context: str) -> List[str]:
    q_up = question.upper()
    if "HALF ADDER" in q_up:
        return ["HALF_ADDER"]
    found: List[str] = []
    for gate_name in ("XNOR", "NAND", "XOR", "NOR", "AND", "NOT", "OR"):
        if re.search(rf"\b{gate_name}\b", q_up):
            if gate_name not in found:
                found.append(gate_name)
    if found:
        return found[:2]
    # Inspect board summary / answer / context for gate implied by truth table (e.g. A B ^ C -> AND)
    context_up = f"{board_summary} {board_context} {answer}".upper()
    for gate_name in ("XNOR", "NAND", "XOR", "NOR", "AND", "NOT", "OR"):
        if re.search(rf"\b{gate_name}\s+GATE\b", context_up):
            return [gate_name]
    if "^" in context_up or "∧" in context_up or "0 1 0" in context_up or "1 1 1" in context_up:
        return ["AND"]
    if "∨" in context_up:
        return ["OR"]
    if "⊕" in context_up:
        return ["XOR"]
    return ["AND"]


def _truth_table_explicitly_requested(question: str) -> bool:
    q = question.lower()
    return bool(re.search(r"\b(truth\s*table|table|all\s+rows|full\s+rows)\b", q))


def _build_logic_gate_circuit(
    gates: List[str],
    inputs_hint: Optional[List[str]] = None,
    output_hint: Optional[str] = None,
    include_truth_table: bool = False,
    detected_rows: Optional[List[List[str]]] = None,
) -> Tuple[str, List[Dict[str, Any]]]:
    """Build crisp IEEE-standard logic gate circuit elements strictly matching what was requested."""
    if gates == ["HALF_ADDER"]:
        title = "Half Adder Logic Circuit (XOR + AND)"
        elements: List[Dict[str, Any]] = [
            {"kind": "text", "x": 20, "y": 24, "text": title, "fontSize": 16},
            {"kind": "circle", "cx": 42, "cy": 100, "r": 5, "label": "A"},
            {"kind": "circle", "cx": 42, "cy": 220, "r": 5, "label": "B"},
            {"kind": "line", "x1": 42, "y1": 100, "x2": 180, "y2": 100},
            {"kind": "line", "x1": 90, "y1": 100, "x2": 90, "y2": 205},
            {"kind": "circle", "cx": 90, "cy": 100, "r": 4},
            {"kind": "line", "x1": 90, "y1": 205, "x2": 180, "y2": 205},
            {"kind": "line", "x1": 42, "y1": 220, "x2": 180, "y2": 245},
            {"kind": "line", "x1": 120, "y1": 220, "x2": 120, "y2": 140},
            {"kind": "circle", "cx": 120, "cy": 220, "r": 4},
            {"kind": "line", "x1": 120, "y1": 140, "x2": 180, "y2": 140},
            {"kind": "logic_gate", "gate": "XOR", "x": 180, "y": 80, "w": 150, "h": 80, "inputs": ["A", "B"], "output": "Sum = A ⊕ B", "label": "XOR"},
            {"kind": "logic_gate", "gate": "AND", "x": 180, "y": 190, "w": 150, "h": 80, "inputs": ["A", "B"], "output": "Carry = A · B", "label": "AND"},
            {"kind": "text", "x": 20, "y": 310, "text": "Sum = A ⊕ B   |   Carry = A · B", "fontSize": 14},
        ]
        return title, elements

    primary = gates[0] if gates else "AND"
    if inputs_hint and len(inputs_hint) >= 1:
        g_inputs = inputs_hint[:3] if primary != "NOT" else [inputs_hint[0]]
    else:
        g_inputs = ["A"] if primary == "NOT" else ["A", "B"]
    out_label = (output_hint or ("Y" if len(g_inputs) != 2 or "C" in g_inputs else "C")).strip() or "C"
    title = f"{len(g_inputs)}-Input {primary} Logic Gate" if primary != "NOT" else "NOT Inverter Gate"
    return title, _clean_gate_diagram_elements(
        [{"kind": "logic_gate", "gate": primary, "x": 115, "y": 85, "w": 160, "h": max(95, 36 * len(g_inputs)), "inputs": g_inputs, "output": out_label, "label": primary}],
        inputs_hint=g_inputs,
        include_truth_table=include_truth_table,
        detected_rows=detected_rows,
    )


def _clean_gate_diagram_elements(
    elements: List[Dict[str, Any]],
    inputs_hint: Optional[List[str]] = None,
    include_truth_table: bool = False,
    detected_rows: Optional[List[List[str]]] = None,
) -> List[Dict[str, Any]]:
    """Strip duplicate pin wires/labels; draw truth table ONLY when requested, matching exact board rows."""
    gates = [el for el in elements if el.get("kind") == "logic_gate"]
    if not gates:
        return elements

    if len(gates) == 1:
        g = dict(gates[0])
        gate_type = str(g.get("gate") or "AND").upper()
        if inputs_hint and len(inputs_hint) >= 1:
            g_inputs = inputs_hint
        else:
            raw_in = g.get("inputs") or (["A"] if gate_type in ("NOT", "BUFFER") else ["A", "B"])
            g_inputs = [re.sub(r"^(?:input|in)\s+", "", str(x), flags=re.I).strip() or "A" for x in raw_in][:4]
        raw_out = str(g.get("output") or "Y").strip()
        raw_out = re.sub(r"^(?:output|out)\s+", "", raw_out, flags=re.I).strip() or "Y"

        # Center the gate prominently when no truth table was asked for
        gate_x = 115 if include_truth_table else 165
        gate_w = 160 if include_truth_table else 210
        gate_h = max(95 if include_truth_table else 120, 38 * len(g_inputs))

        cleaned_single: List[Dict[str, Any]] = [
            {"kind": "logic_gate", "gate": gate_type, "x": gate_x, "y": 85, "w": gate_w, "h": gate_h, "inputs": g_inputs, "output": raw_out, "label": gate_type},
        ]
        expr_rhs = f" {' · '.join(g_inputs)}" if gate_type == "AND" else (
            f" {' + '.join(g_inputs)}" if gate_type == "OR" else (
                f" {' ⊕ '.join(g_inputs)}" if gate_type == "XOR" else _TRUTH_OPS.get(gate_type, ("", ""))[0]
            )
        )
        formula_line = f"{raw_out} = {expr_rhs.strip()}" if "=" not in raw_out and expr_rhs else _TRUTH_OPS.get(gate_type, (f"{raw_out}", ""))[0]
        cleaned_single.append({"kind": "text", "x": 24, "y": 32, "text": f"{len(g_inputs)}-Input {gate_type} Logic Gate" if gate_type != "NOT" else "NOT Inverter Gate", "fontSize": 17})
        cleaned_single.append({"kind": "text", "x": 24, "y": 275, "text": f"Boolean Expression: {formula_line}", "fontSize": 14})

        if not include_truth_table:
            return cleaned_single

        # Only include truth table when requested, and strictly use user's exact rows if present
        expected_cols = len(g_inputs) + 1
        rows_to_draw: List[List[str]] = []
        if detected_rows:
            rows_to_draw = [r for r in detected_rows if isinstance(r, list) and len(r) == expected_cols][:8]
        if not rows_to_draw:
            if len(g_inputs) == 2 and gate_type in ("AND", "OR", "NAND", "NOR", "XOR", "XNOR", "NOT"):
                rows_to_draw = _gate_truth_rows(gate_type)
            elif len(g_inputs) == 1 and gate_type == "NOT":
                rows_to_draw = _gate_truth_rows("NOT")

        if rows_to_draw:
            headers = list(g_inputs) + [raw_out]
            tx, ty, tw = 380, 60, 200
            row_h = 36
            th = 36 + len(rows_to_draw) * row_h
            col_w = tw / expected_cols
            cleaned_single.append({"kind": "rect", "x": tx, "y": ty, "w": tw, "h": th})
            cleaned_single.append({"kind": "line", "x1": tx, "y1": ty + 36, "x2": tx + tw, "y2": ty + 36})
            for c_idx in range(1, expected_cols):
                cx = round(tx + c_idx * col_w, 1)
                cleaned_single.append({"kind": "line", "x1": cx, "y1": ty, "x2": cx, "y2": ty + th})
            for c_idx, h_text in enumerate(headers):
                hx = round(tx + (c_idx + 0.5) * col_w, 1)
                cleaned_single.append({"kind": "text", "x": hx, "y": ty + 24, "text": h_text, "fontSize": 14, "align": "center"})
            for r_idx, row in enumerate(rows_to_draw):
                ry = ty + 36 + r_idx * row_h + 24
                if r_idx > 0:
                    cleaned_single.append({"kind": "line", "x1": tx, "y1": ty + 36 + r_idx * row_h, "x2": tx + tw, "y2": ty + 36 + r_idx * row_h})
                for c_idx, cell in enumerate(row):
                    cx = round(tx + (c_idx + 0.5) * col_w, 1)
                    cleaned_single.append({"kind": "text", "x": cx, "y": ry, "text": str(cell), "fontSize": 14, "align": "center"})
        return cleaned_single

    # Multi-gate circuit: keep gate primitives + connecting wires, but strip colliding Input/Output pin text
    pin_labels = set()
    for g in gates:
        for inp in (g.get("inputs") or []):
            s = str(inp).strip().lower()
            pin_labels.update({s, f"input {s}"})
        out_s = str(g.get("output") or "").strip().lower()
        if out_s:
            pin_labels.update({out_s, f"output {out_s}"})

    filtered: List[Dict[str, Any]] = []
    for el in elements:
        if el.get("kind") == "text":
            txt = str(el.get("text") or el.get("label") or "").strip().lower()
            if txt in pin_labels or re.match(r"^(input|output)\s+[a-z0-9]$", txt):
                continue
        filtered.append(el)
    return filtered


def _normalize_drawing_elements(raw_elements: Any) -> List[Dict[str, Any]]:
    """Validate and normalize AI-generated vector drawing primitives."""
    if not isinstance(raw_elements, list):
        return []
    allowed_kinds = {"logic_gate", "rect", "rectangle", "circle", "line", "wire", "arrow", "text", "path"}
    normalized: List[Dict[str, Any]] = []
    for item in raw_elements[:48]:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip().lower()
        if kind not in allowed_kinds:
            continue
        if kind == "rectangle":
            kind = "rect"
        elif kind == "wire":
            kind = "line"

        clean_item: Dict[str, Any] = {"kind": kind}
        for num_key in ("x", "y", "w", "h", "cx", "cy", "r", "x1", "y1", "x2", "y2", "fontSize"):
            if num_key in item and isinstance(item[num_key], (int, float)):
                clean_item[num_key] = round(float(item[num_key]), 2)

        if kind == "logic_gate":
            gate_val = str(item.get("gate") or item.get("label") or "AND").strip().upper()
            clean_item["gate"] = gate_val if gate_val in ("AND", "OR", "NOT", "NAND", "NOR", "XOR", "XNOR", "BUFFER") else "AND"
            if isinstance(item.get("inputs"), list):
                clean_item["inputs"] = [_clean_plain_text(inp) for inp in item["inputs"][:4] if _clean_plain_text(inp)]
            if item.get("output") is not None:
                clean_item["output"] = _clean_plain_text(item.get("output"))
            clean_item.setdefault("x", 120)
            clean_item.setdefault("y", 90)
            clean_item.setdefault("w", 150)
            clean_item.setdefault("h", 95)
        if kind == "path" and isinstance(item.get("d"), str) and item["d"].strip():
            clean_item["d"] = item["d"].strip()
        elif kind == "path":
            continue
        if item.get("text") is not None:
            clean_item["text"] = _clean_plain_text(item.get("text"))
        if item.get("label") is not None:
            clean_item["label"] = _clean_plain_text(item.get("label"))
        if item.get("align") in ("left", "center", "right"):
            clean_item["align"] = item.get("align")
        if item.get("color") and isinstance(item["color"], str):
            clean_item["color"] = item["color"].strip()[:24]
        if item.get("dashed") is True:
            clean_item["dashed"] = True
        normalized.append(clean_item)
    return normalized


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


async def _analyze_canvas_before_do(
    orchestrator: AIOrchestrator,
    tenant_id: str,
    image_base64: Optional[str],
    board_context: str,
    question: str,
    topic_line: str,
) -> Tuple[str, Optional[List[str]], Optional[str], Optional[str], Optional[List[List[str]]]]:
    """Stage 1: Inspect the whiteboard visually first so Do acts strictly on verified canvas content."""
    if not image_base64:
        return "", None, None, None, None

    vision_prompt = (
        "You are a precision whiteboard inspection engine.\n"
        "FIRST analyze everything written or drawn on the attached whiteboard image before generating any answer.\n"
        "MICRO-STROKE & MATH BOUND RULE: Carefully scan top, bottom, corners, superscripts, and subscripts around EVERY handwritten symbol! In particular:\n"
        "- For integrals '∫', check below/bottom-left AND above/top-right for small limits (such as '0' and '1' -> definite integral '∫₀¹ ... dx'). NEVER drop small bounds or turn a definite integral into an indefinite integral.\n"
        "- For summations, limits, exponents, subscripts, minus signs, decimals, and differential tails (dx, dt), transcribe every small stroke faithfully.\n"
        "- Carefully preserve the EXACT rows written by the user without inventing missing rows, and distinguish input columns from output columns (for example, 'A B ^ C' with rows 0 1 0 / 1 0 0 / 1 1 1 has 2 inputs ['A', 'B'], operator '^' = AND, output 'C', and 3 rows — NOT 4 rows).\n"
        "Return ONLY raw valid JSON (no markdown fences):\n"
        "{\n"
        '  "transcribed_content": "Exact text, integral/sum bounds (e.g. ∫_0^1 x dx), truth table rows, equations, or symbols seen on the board",\n'
        '  "content_summary": "1 concise sentence summarizing what is drawn/written",\n'
        '  "detected_inputs": ["List of input labels if truth table or logic diagram, else empty []"],\n'
        '  "detected_output": "Output variable name if applicable, else null",\n'
        '  "detected_gate": "AND | OR | NOT | NAND | NOR | XOR | XNOR | null",\n'
        '  "detected_rows": [["Exact rows as arrays of strings if a table is shown on the board, else []"]]\n'
        "}"
    )
    ctx_line = f"{board_context}\n" if board_context else ""
    req = AIRequest(
        messages=[AIMessage(role="user", content=f"{topic_line}{ctx_line}Inspect this whiteboard for instruction: {question}", image_base64=image_base64)],
        system_prompt=vision_prompt,
        temperature=0.0,
        max_tokens=700,
        institution_id=tenant_id,
        image_base64=image_base64,
        disable_thinking=True,
    )
    raw = ""
    try:
        async for chunk in orchestrator.generate_stream(req):
            if chunk.text:
                raw += chunk.text
    except Exception as e:
        logger.warning(f"Stage-1 canvas vision analysis warning: {e}")
        return "", None, None, None, None

    parsed = _extract_json_object(raw)
    if not parsed:
        return "", None, None, None, None

    transcribed = _clean_plain_text(parsed.get("transcribed_content"))
    summary = _clean_plain_text(parsed.get("content_summary"))
    det_inputs = parsed.get("detected_inputs")
    inputs_clean = [_clean_plain_text(x) for x in det_inputs if _clean_plain_text(x)][:4] if isinstance(det_inputs, list) else None
    det_out = _clean_plain_text(parsed.get("detected_output")) or None
    det_gate_raw = str(parsed.get("detected_gate") or "").strip().upper()
    det_gate = det_gate_raw if det_gate_raw in ("AND", "OR", "NOT", "NAND", "NOR", "XOR", "XNOR") else None
    det_rows_raw = parsed.get("detected_rows")
    det_rows: Optional[List[List[str]]] = None
    if isinstance(det_rows_raw, list):
        cleaned_rows = [
            [str(c).strip() for c in r]
            for r in det_rows_raw
            if isinstance(r, list) and len(r) >= 2
        ]
        if cleaned_rows:
            det_rows = cleaned_rows

    parts = []
    if transcribed:
        parts.append(f"Verified Board Transcription: {transcribed}")
    if summary:
        parts.append(f"Verified Board Summary: {summary}")
    if inputs_clean:
        parts.append(f"Detected Inputs: {', '.join(inputs_clean)}" + (f" -> Output: {det_out}" if det_out else ""))
    if det_gate:
        parts.append(f"Detected Logic Gate from Board: {det_gate}")
    if det_rows:
        parts.append(f"Exact Board Rows ({len(det_rows)} rows): {det_rows}")
    return "\n".join(parts), inputs_clean or None, det_out, det_gate, det_rows


@router.post("/ask-about-canvas", response_model=CanvasAskResponse)
async def ask_about_canvas(
    payload: CanvasAskRequest,
    token_payload: dict = Depends(get_current_token_payload),
    db: AsyncSession = Depends(get_db),
):
    """Analyze the current whiteboard canvas first (image + vector/formula objects), then execute user instruction."""
    tenant_id = (token_payload or {}).get("institution_id") or "demo-inst-001"
    orchestrator = AIOrchestrator()
    board_context = _extract_board_text_context(payload.strokes_json)
    has_canvas = bool(payload.image_base64 or board_context)
    role_label = "teacher preparing explanations" if payload.role == "teacher" else "student learning in class"
    topic_line = f"Topic: {payload.topic_name}\n" if payload.topic_name else ""

    # Stage 1: Analyze the canvas thoroughly BEFORE generating response/drawings
    verified_analysis, stage1_inputs, stage1_output, stage1_gate, stage1_rows = await _analyze_canvas_before_do(
        orchestrator=orchestrator,
        tenant_id=tenant_id,
        image_base64=payload.image_base64,
        board_context=board_context,
        question=payload.question.strip(),
        topic_line=topic_line,
    )

    # Guard: if user references "this" ("create for this", "solve this") on a completely empty canvas
    q_lower = payload.question.strip().lower()
    references_board = bool(re.search(r"\b(this|these|above|drawn|written|diagram|table)\b", q_lower))
    has_explicit_spec = bool(re.search(r"\b(and|or|not|nand|nor|xor|xnor|half adder|parabol|sine|cos|triangle|circle|y\s*=)\b", q_lower))
    if not has_canvas and references_board and not has_explicit_spec:
        return CanvasAskResponse(
            answer="The whiteboard appears empty right now. Please write or draw your content on the board (or specify what you want created, such as 'draw an AND logic gate') and run Do again.",
            board_summary=None,
            key_points=["Write or draw on the whiteboard first", "Or name the exact gate, formula, or diagram in Do"],
            follow_up_suggestions=["Draw AND logic gate circuit", "Plot a parabolic graph", "Explain simply"],
            drawing_elements=[],
            analyzed_canvas=False,
        )

    system_prompt = (
        f"You are EduOS AI Assistant helping a {role_label} on an interactive digital whiteboard.\n"
        "Inspect the provided whiteboard image (if attached) and board telemetry carefully to understand any equations, truth tables, logic gates, diagrams, handwriting, or notes on the canvas, and execute or answer ONLY what the user asked.\n"
        "STRICT SCOPE RULE: Do ONLY what the user requested — do NOT over-perform or add unrequested truth tables, extra gates, or extra rows not present on the board. If the user wrote rows and asked 'logic gate for this', draw ONLY the logic gate symbol (do NOT redraw their truth table unless they explicitly asked for a truth table). Stick strictly to the exact values/rows shown on the board.\n"
        "FORMATTING RULES: Write every text field in clean, natural plain text. NEVER use markdown formatting like **, *, #, or backticks (`). Use numbered lists (1., 2., 3.) or clean Unicode math symbols (like x², y², √x, π, ×, ÷, ·, ⊕) instead.\n"
        "CANVAS DRAWING CAPABILITY: Whenever the user asks to draw, create, build, make, sketch, diagram, wire, or construct something directly on the whiteboard (such as logic gates, circuit diagrams, flowcharts, geometry shapes, or labeled diagrams), populate \"drawing_title\" and \"drawing_elements\" inside a 600x340 coordinate box using any of these vector objects:\n"
        '  - {"kind": "logic_gate", "gate": "AND|OR|NOT|NAND|NOR|XOR|XNOR", "x": 115, "y": 85, "w": 160, "h": 105, "inputs": ["A", "B"], "output": "Y", "label": "AND"}\n'
        '    (IMPORTANT for logic_gate: it AUTOMATICALLY draws its own input wires, terminal pins, input letters, output wire, and output label — NEVER add extra line or text items for its inputs/output pins!)\n'
        '  - {"kind": "rect", "x": 380, "y": 60, "w": 190, "h": 180, "label": "Optional box label"}\n'
        '  - {"kind": "circle", "cx": 150, "cy": 150, "r": 45, "label": "Optional"}\n'
        '  - {"kind": "line", "x1": 60, "y1": 120, "x2": 180, "y2": 120}\n'
        '  - {"kind": "arrow", "x1": 200, "y1": 120, "x2": 320, "y2": 120, "label": "Signal"}\n'
        '  - {"kind": "text", "x": 20, "y": 30, "text": "Title or label", "fontSize": 16}\n'
        '  - {"kind": "path", "d": "M 50 50 L 150 50 L 100 130 Z"}\n'
        "Return ONLY a valid JSON object (no markdown fences) with these exact keys:\n"
        "{\n"
        '  "answer": "Clear, well-structured, concise step-by-step response in plain text addressing the user instruction in context of the board",\n'
        '  "board_summary": "1 short sentence describing what is currently on the whiteboard (or null if canvas is empty)",\n'
        '  "key_points": ["Up to 3 concise takeaway points"],\n'
        '  "follow_up_suggestions": ["Up to 3 short follow-up actions the user can tap next"],\n'
        '  "plottable_expression": "ONLY if the user asks to plot/graph OR solves a plottable equation/curve/surface, provide a valid expression in mathjs syntax: e.g. \'x^2\', \'sin(x)\', \'2*x + 1\' for 2D (y=f(x)) or \'x^2 + y^2\', \'sin(x)*cos(y)\' for 3D (z=f(x,y)); otherwise null",\n'
        '  "plot_title": "Short title for the plotted curve if plottable_expression is non-null (e.g. \'y = x² (Parabolic Graph)\'), otherwise null",\n'
        '  "drawing_title": "Short title of the diagram/circuit if drawing on canvas, otherwise null",\n'
        '  "drawing_elements": []\n'
        "}"
    )

    ctx_parts = [p for p in [board_context, verified_analysis] if p]
    ctx_line = ("\n".join(ctx_parts) + "\n") if ctx_parts else "No vector objects detected on canvas.\n"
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
        board_summary_clean = _clean_plain_text(parsed.get("board_summary")) or None
        kps = parsed.get("key_points")
        fups = parsed.get("follow_up_suggestions")
        raw_expr = parsed.get("plottable_expression")
        plottable_expr = str(raw_expr).strip() if isinstance(raw_expr, str) and str(raw_expr).strip().lower() not in ("", "null", "none") else None
        raw_plot_title = parsed.get("plot_title")
        plot_title = _clean_plain_text(raw_plot_title) if isinstance(raw_plot_title, str) and str(raw_plot_title).strip().lower() not in ("", "null", "none") else None

        drawing_elements = _normalize_drawing_elements(parsed.get("drawing_elements"))
        raw_draw_title = parsed.get("drawing_title")
        drawing_title = _clean_plain_text(raw_draw_title) if isinstance(raw_draw_title, str) and str(raw_draw_title).strip().lower() not in ("", "null", "none") else None

        if _is_logic_gate_draw_request(payload.question, board_summary_clean or "", clean_answer, f"{board_context}\n{verified_analysis}"):
            want_table = _truth_table_explicitly_requested(payload.question)
            has_logic_gate_prim = any(el.get("kind") == "logic_gate" for el in drawing_elements)
            inferred_gates = [stage1_gate] if stage1_gate and not re.search(r"\b(HALF ADDER|XNOR|NAND|XOR|NOR|AND|NOT|OR)\b", payload.question.upper()) else _infer_gate_types(
                payload.question,
                board_summary_clean or "",
                clean_answer,
                f"{board_context}\n{verified_analysis}",
            )
            if not has_logic_gate_prim:
                drawing_title, drawing_elements = _build_logic_gate_circuit(
                    inferred_gates,
                    inputs_hint=stage1_inputs,
                    output_hint=stage1_output,
                    include_truth_table=want_table,
                    detected_rows=stage1_rows,
                )
            else:
                gate_count = sum(1 for el in drawing_elements if el.get("kind") == "logic_gate")
                if gate_count == 1:
                    if stage1_output:
                        for el in drawing_elements:
                            if el.get("kind") == "logic_gate":
                                el["output"] = stage1_output
                    drawing_elements = _clean_gate_diagram_elements(
                        drawing_elements,
                        inputs_hint=stage1_inputs,
                        include_truth_table=want_table,
                        detected_rows=stage1_rows,
                    )
                else:
                    drawing_elements = _clean_gate_diagram_elements(
                        drawing_elements,
                        include_truth_table=want_table,
                        detected_rows=stage1_rows,
                    )

        return CanvasAskResponse(
            answer=clean_answer,
            board_summary=board_summary_clean,
            key_points=[_clean_plain_text(x) for x in kps if _clean_plain_text(x)][:4] if isinstance(kps, list) else [],
            follow_up_suggestions=[_clean_plain_text(x) for x in fups if _clean_plain_text(x)][:3] if isinstance(fups, list) else [],
            plottable_expression=plottable_expr,
            plot_title=plot_title,
            drawing_elements=drawing_elements,
            drawing_title=drawing_title,
            analyzed_canvas=has_canvas,
            provider_used=provider_used,
        )

    cleaned = _clean_plain_text(raw_text)
    cleaned = re.sub(r'^\{\s*(?:"answer"\s*:\s*"?)?', "", cleaned).rstrip("}").strip()
    if not cleaned:
        cleaned = "I inspected the current topic and canvas. Please share a bit more detail or draw/write on the board so I can walk through it step by step."

    fallback_draw_elements: List[Dict[str, Any]] = []
    fallback_draw_title: Optional[str] = None
    if _is_logic_gate_draw_request(payload.question, "", cleaned, board_context):
        gates = _infer_gate_types(payload.question, "", cleaned, board_context)
        fallback_draw_title, fallback_draw_elements = _build_logic_gate_circuit(
            gates,
            inputs_hint=stage1_inputs,
            output_hint=stage1_output,
            include_truth_table=_truth_table_explicitly_requested(payload.question),
            detected_rows=stage1_rows,
        )

    return CanvasAskResponse(
        answer=cleaned,
        board_summary="Canvas context analyzed" if has_canvas else None,
        key_points=[],
        follow_up_suggestions=["Explain step by step", "Give a simple example", "Practice question"],
        plottable_expression=None,
        plot_title=None,
        drawing_elements=fallback_draw_elements,
        drawing_title=fallback_draw_title,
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
