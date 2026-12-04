import json
import pytest
from unittest.mock import MagicMock, AsyncMock
from fastapi.testclient import TestClient

from app.main import app
from app.ai.orchestrator import AIOrchestrator
from app.ai.providers.base import AIRequest, AIMessage, AIChunk
from app.features.canvas.router import _extract_json_object, _summarize_stroke_context

client = TestClient(app)


def test_provider_priorities_aligned():
    orchestrator = AIOrchestrator()
    names = [p.name for p in orchestrator.providers]
    assert names[0] == "nvidia_nim"
    assert names[1] == "google_gemini"
    assert names[2] == "groq"
    assert names[-1] == "fallback_local"


@pytest.mark.asyncio
async def test_orchestrator_skips_non_vision_providers_for_images():
    orchestrator = AIOrchestrator()
    orchestrator.providers[0].supports_vision = False
    orchestrator.providers[0].health_check = AsyncMock(return_value=True)
    orchestrator.providers[0].generate = MagicMock(side_effect=AssertionError("Should not call non-vision provider"))

    async def mock_vision_gen(request):
        yield AIChunk(text="A = B", provider_name="google_gemini")
        yield AIChunk(text="", is_final=True, provider_name="google_gemini")

    orchestrator.providers[1].supports_vision = True
    orchestrator.providers[1].health_check = AsyncMock(return_value=True)
    orchestrator.providers[1].generate = mock_vision_gen

    req = AIRequest(
        messages=[AIMessage(role="user", content="Transcribe", image_base64="ZmFrZQ==")],
        image_base64="ZmFrZQ=="
    )
    chunks = []
    async for chunk in orchestrator.generate_stream(req):
        chunks.append(chunk)

    assert len(chunks) == 2
    assert chunks[0].text == "A = B"
    assert chunks[0].provider_name == "google_gemini"


def test_extract_json_object_with_fences():
    raw = "Here is the analysis:\n```json\n{\"formula_text\": \"A = B\", \"content_type\": \"math_equation\"}\n```"
    parsed = _extract_json_object(raw)
    assert parsed is not None
    assert parsed["formula_text"] == "A = B"
    assert parsed["content_type"] == "math_equation"


def test_summarize_stroke_context():
    strokes = [
        {"type": "stroke", "geometry_json": "[]"},
        {"type": "shape", "recognized_as": "arrow", "geometry_json": "{}"},
    ]
    summary = _summarize_stroke_context(strokes)
    assert "1 freehand strokes" in summary
    assert "1x arrow" in summary


def test_recognize_formula_rich_json(monkeypatch):
    async def fake_stream(self, request):
        payload = {
            "formula_text": "A = B",
            "content_type": "math_equation",
            "transcription": "A = B",
            "latex": "A = B",
            "plottable_expression": None,
            "summary": "Equality stating A equals B.",
            "concepts": ["Equality", "Equivalence"],
            "detected_language": "en"
        }
        yield AIChunk(text=json.dumps(payload), provider_name="nvidia_nim")
        yield AIChunk(text="", is_final=True, provider_name="nvidia_nim")

    monkeypatch.setattr(AIOrchestrator, "generate_stream", fake_stream)

    res = client.post(
        "/api/v1/canvas/test-sess/recognize-formula",
        json={"image_base64": "ZmFrZQ==", "strokes_json": "[]"}
    )
    assert res.status_code == 200
    body = res.json()
    assert body["formula_text"] == "A = B"
    assert body["content_type"] == "math_equation"
    assert body["plottable_expression"] is None
    assert body["provider_used"] == "nvidia_nim"
    assert "Equality" in body["concepts"]


@pytest.mark.asyncio
async def test_get_canvas_session_tolerates_duplicate_rows():
    from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
    from app.db.models import Base, CanvasSession
    from app.db.session import get_db

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)
    async with session_factory() as db:
        db.add(CanvasSession(id="sess-1", institution_id="demo-inst-001", topic_id="dynamic-ai-scope", owner_user_id="user-demo-001"))
        db.add(CanvasSession(id="sess-2", institution_id="demo-inst-001", topic_id="dynamic-ai-scope", owner_user_id="user-demo-001"))
        await db.commit()

    async def override_get_db():
        async with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = override_get_db
    try:
        res = client.get("/api/v1/canvas/session?topic_id=dynamic-ai-scope")
        assert res.status_code == 200
        assert res.json()["id"] in ("sess-1", "sess-2")
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


def test_ask_about_canvas_analyzes_board_and_returns_structured_answer(monkeypatch):
    captured_requests = []

    async def fake_stream(self, request):
        captured_requests.append(request)
        payload = {
            "answer": "Newton's second law states F = m * a, meaning net force equals mass times acceleration.",
            "board_summary": "Equation F = m * a written on the whiteboard.",
            "key_points": ["F = Force (Newtons)", "m = Mass (kg)", "a = Acceleration (m/s^2)"],
            "follow_up_suggestions": ["Solve a sample problem", "What are the units?"],
        }
        yield AIChunk(text=json.dumps(payload), provider_name="nvidia_nim")
        yield AIChunk(text="", is_final=True, provider_name="nvidia_nim")

    monkeypatch.setattr(AIOrchestrator, "generate_stream", fake_stream)

    res = client.post(
        "/api/v1/canvas/ask-about-canvas",
        json={
            "question": "What does this equation mean?",
            "role": "student",
            "topic_name": "Laws of Motion",
            "image_base64": "ZmFrZQ==",
            "strokes_json": json.dumps([
                {"type": "text", "geometry_json": json.dumps({"text": "F = m * a", "x": 100, "y": 100})}
            ]),
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["analyzed_canvas"] is True
    assert "Newton's second law" in body["answer"]
    assert "F = m * a" in body["board_summary"]
    assert len(body["key_points"]) == 3
    assert len(body["follow_up_suggestions"]) == 2
    assert captured_requests[0].image_base64 == "ZmFrZQ=="
    assert "F = m * a" in captured_requests[0].messages[0].content


def test_plot_formula_endpoint_valid_and_invalid_expressions():
    res = client.post(
        "/api/v1/canvas/local-board/plot",
        json={"formula_text": "y = x^2 + 2x"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["chart_type"] == "line"
    assert len(body["labels"]) == 33
    assert body["series"][0]["name"] == "y = x^2 + 2x"
    # At x = 0 (index 16), y = 0; at x = 2 (index 20), y = 2^2 + 4 = 8
    idx_2 = body["labels"].index("2")
    assert body["series"][0]["data"][idx_2] == 8.0

    # Non-plottable / unsafe expressions are cleanly rejected with 400
    bad_eq = client.post(
        "/api/v1/canvas/local-board/plot",
        json={"formula_text": "A = B"},
    )
    assert bad_eq.status_code == 400

    unsafe_eq = client.post(
        "/api/v1/canvas/local-board/plot",
        json={"formula_text": "__import__('os').system('echo hi')"},
    )
    assert unsafe_eq.status_code == 400


def test_teacher_resource_studio_endpoints(monkeypatch):
    import zipfile
    import io

    async def fake_stream(self, request):
        if "presentation slides" in (request.system_prompt or "").lower():
            payload = {
                "title": "Backpropagation",
                "subtitle": "Lecture Deck",
                "slides": [
                    {"title": "Intro", "bullets": ["Chain rule", "Gradients"], "speaker_notes": "Start with 1D."}
                ],
            }
        else:
            payload = {
                "title": "Lecture: Backpropagation",
                "overview": "How neural nets compute gradients.",
                "learning_objectives": ["Understand chain rule"],
                "key_concepts": [{"term": "Gradient", "explanation": "Rate of change"}],
                "worked_example": {"problem": "Compute dL/dw", "solution_steps": ["Step 1", "Step 2"]},
                "board_summary": ["Forward pass", "Backward pass"],
                "quiz_questions": [{"question": "What is used?", "answer": "Chain rule"}],
            }
        yield AIChunk(text=json.dumps(payload), provider_name="nvidia_nim")
        yield AIChunk(text="", is_final=True, provider_name="nvidia_nim")

    monkeypatch.setattr(AIOrchestrator, "generate_stream", fake_stream)

    res_content = client.post("/api/v1/canvas/teacher-resources", json={"topic": "Backpropagation"})
    assert res_content.status_code == 200
    assert res_content.json()["title"] == "Lecture: Backpropagation"

    res_outline = client.post("/api/v1/canvas/ppt-outline", json={"topic": "Backpropagation", "slide_count": 4})
    assert res_outline.status_code == 200
    assert len(res_outline.json()["slides"]) == 1

    res_pptx = client.post(
        "/api/v1/canvas/generate-ppt",
        json={
            "topic": "Backpropagation",
            "slides": [{"title": "Intro", "bullets": ["Chain rule", "Gradients"]}],
        },
    )
    assert res_pptx.status_code == 200
    assert res_pptx.content[:2] == b"PK"
    with zipfile.ZipFile(io.BytesIO(res_pptx.content), "r") as zf:
        names = zf.namelist()
        assert "[Content_Types].xml" in names
        assert "ppt/presentation.xml" in names
        assert "ppt/slides/slide1.xml" in names
        assert "ppt/slides/slide2.xml" in names

    from app.rag.tavily_client import IsolatedTavilyClient
    monkeypatch.setattr(
        IsolatedTavilyClient,
        "search_images_and_resources",
        lambda self, q, max_results=6: {
            "images": [{"url": "https://example.com/diagram.png", "description": "Diagram"}],
            "resources": [{"title": "Guide", "url": "https://example.com", "snippet": "Notes"}],
        },
    )
    res_img = client.post("/api/v1/canvas/fetch-images", json={"query": "Backpropagation"})
    assert res_img.status_code == 200
    assert len(res_img.json()["images"]) == 1


def test_ask_about_canvas_recovers_truncated_json_and_strips_markdown(monkeypatch):
    truncated = (
        '{\n  "answer": "The whiteboard shows **x = y**. This is a **linear equation**, not a parabola.\\n\\n'
        '* Plot a parabola with y = x²\\n'
        'If you want a **parabolic graph**, use y = x^2.\\n\\n**How to plot x = y² ('
    )

    async def fake_stream(self, request):
        assert request.disable_thinking is True
        assert request.max_tokens >= 2000
        yield AIChunk(text=truncated, provider_name="nvidia_nim")
        yield AIChunk(text="", is_final=True, provider_name="nvidia_nim")

    monkeypatch.setattr(AIOrchestrator, "generate_stream", fake_stream)

    res = client.post(
        "/api/v1/canvas/ask-about-canvas",
        json={
            "question": "do plot this in a parabolic graph",
            "role": "teacher",
            "image_base64": "ZmFrZQ==",
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert "{" not in body["answer"]
    assert '"answer"' not in body["answer"]
    assert "**" not in body["answer"]
    assert "\\n" not in body["answer"]
    assert "linear equation" in body["answer"]
    assert "• Plot a parabola with y = x²" in body["answer"]


def test_all_four_canvas_ai_tools_return_clean_structured_responses(monkeypatch):
    async def fake_stream(self, request):
        sys_prompt = (request.system_prompt or "").lower()
        if "research assistant" in sys_prompt:
            payload = {
                "title": "**Quadratic Parabola** Overview",
                "summary": "A **parabola** is symmetric about its vertex.",
                "key_points": ["* Standard form: `y = a*x^2`", "**Vertex** at (0, 0)"],
                "sources": [],
            }
        elif "visual concept breakdown" in sys_prompt:
            payload = {
                "recognized_text": "y = x^2",
                "concept_title": "**Quadratic Function**",
                "definition": "Produces a smooth *U-shaped* curve.",
                "real_world_analogy": "Analogy: **Satellite dish** focusing signals.",
                "components": [
                    {"name": "**Vertex**", "role": "Turning point `(0, 0)`"},
                    {"name": "Axis", "role": "Mirror symmetry line"},
                    {"name": "Focus", "role": "Focal point"},
                ],
            }
        elif "transcription engine" in sys_prompt:
            payload = {
                "formula_text": "y = x^2",
                "content_type": "math_equation",
                "transcription": "y = x^2",
                "latex": "y = x^2",
                "plottable_expression": "x^2",
                "summary": "**Parabola** curve equation.",
                "concepts": ["**Parabola**"],
                "detected_language": "math",
            }
        else:
            payload = {
                "answer": "Plotted **y = x²** on the whiteboard.",
                "board_summary": "Equation **x = y** updated to parabola",
                "key_points": ["* Vertex at origin"],
                "follow_up_suggestions": ["Shift parabola right by 2"],
                "plottable_expression": "x^2",
                "plot_title": "y = x² (Parabolic Graph)",
            }
        yield AIChunk(text=json.dumps(payload), provider_name="nvidia_nim")
        yield AIChunk(text="", is_final=True, provider_name="nvidia_nim")

    monkeypatch.setattr(AIOrchestrator, "generate_stream", fake_stream)
    from app.rag.tavily_client import IsolatedTavilyClient
    monkeypatch.setattr(
        IsolatedTavilyClient,
        "search_external_resources",
        lambda self, q, max_results=3: [{"title": "Parabola Guide", "url": "https://example.com/parabola"}],
    )

    # 1. Plot Math (recognize + plot)
    rec_res = client.post("/api/v1/canvas/s1/recognize-formula", json={"strokes_json": "[]"})
    assert rec_res.status_code == 200
    assert rec_res.json()["plottable_expression"] == "x^2"
    assert "**" not in (rec_res.json()["summary"] or "")

    plot_res = client.post("/api/v1/canvas/s1/plot", json={"formula_text": "y = x^2"})
    assert plot_res.status_code == 200
    assert plot_res.json()["chart_type"] == "line"

    # 2. Visualize AI
    vis_res = client.post("/api/v1/canvas/visualize", json={"text": "y = x^2"})
    assert vis_res.status_code == 200
    assert vis_res.json()["concept_title"] == "Quadratic Function"
    assert "*" not in vis_res.json()["definition"]

    # 3. Web Search
    ws_res = client.post("/api/v1/canvas/web-search", json={"query": "Parabola"})
    assert ws_res.status_code == 200
    assert "**" not in ws_res.json()["title"]
    assert "`" not in ws_res.json()["key_points"][0]

    # 4. Do
    do_res = client.post("/api/v1/canvas/ask-about-canvas", json={"question": "Plot a parabola", "role": "teacher"})
    assert do_res.status_code == 200
    assert do_res.json()["plottable_expression"] == "x^2"
    assert do_res.json()["plot_title"] == "y = x² (Parabolic Graph)"
    assert "**" not in do_res.json()["answer"]
