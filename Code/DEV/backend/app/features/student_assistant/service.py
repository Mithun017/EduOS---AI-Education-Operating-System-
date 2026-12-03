import logging
import time
from typing import Dict, Any, List, Optional
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, and_

from app.db.models import Conversation, Message, StudentUnderstandingState, UserRole, ResponseMode
from app.rag.retrieval import retrieve_relevant_chunks
from app.ai.orchestrator import AIOrchestrator
from app.ai.providers.base import AIRequest, AIMessage
from app.features.student_assistant.schemas import StudentAskRequest
from app.features.admin.telemetry import estimate_tokens, record_telemetry_event

logger = logging.getLogger(__name__)

SIMPLIFY_TRIGGER_PHRASES = [
    "don't understand", "dont understand", "confused", "still lost", "hard to understand",
    "still not understanding", "explain simpler", "simpler", "beginner", "like i'm 5", "eli5"
]

EXAMPLE_TRIGGER_PHRASES = ["example", "give me an example", "show an example", "worked example"]
PRACTICE_TRIGGER_PHRASES = ["practice question", "quiz me", "test me", "question"]
RESET_TRIGGER_PHRASES = ["reset", "go back to normal", "technical version", "standard explanation"]

LEVEL_ORDER = ["technical", "simplified", "beginner", "analogy"]

class StudentAssistantService:
    def __init__(self, session: AsyncSession, orchestrator: Optional[AIOrchestrator] = None):
        self.session = session
        self.orchestrator = orchestrator or AIOrchestrator()

    def _determine_next_level(self, current_level: str, msg: str) -> tuple[str, str]:
        """
        State machine transitioning explanation level.
        Only simplifies on explicit signals.
        Returns: (new_level, response_type)
        """
        msg_lower = msg.lower()

        # Reset signal
        if any(phrase in msg_lower for phrase in RESET_TRIGGER_PHRASES):
            return ("technical", "explanation")

        # Example branch (does not change level, attaches to current level)
        if any(phrase in msg_lower for phrase in EXAMPLE_TRIGGER_PHRASES):
            return (current_level, "example")

        # Practice question branch
        if any(phrase in msg_lower for phrase in PRACTICE_TRIGGER_PHRASES):
            return (current_level, "practice_question")

        # Simplify triggers
        if any(phrase in msg_lower for phrase in SIMPLIFY_TRIGGER_PHRASES):
            if current_level == "technical":
                return ("simplified", "explanation")
            elif current_level == "simplified":
                return ("beginner", "explanation")
            elif current_level == "beginner":
                return ("analogy", "analogy")
            else:
                return ("analogy", "analogy")

        return (current_level, "explanation")

    async def process_student_query(
        self,
        institution_id: str,
        user_id: str,
        req: StudentAskRequest
    ) -> Dict[str, Any]:
        # 1. Privacy Check & Conversation retrieval
        conv = None
        if req.conversation_id:
            stmt = select(Conversation).where(
                and_(
                    Conversation.id == req.conversation_id,
                    Conversation.institution_id == institution_id,
                    Conversation.user_id == user_id,
                    Conversation.role == UserRole.STUDENT
                )
            )
            res = await self.session.execute(stmt)
            conv = res.scalar_one_or_none()

        if not conv:
            conv = Conversation(
                institution_id=institution_id,
                user_id=user_id,
                role=UserRole.STUDENT,
                topic_id=req.topic_id,
                mode="student"
            )
            self.session.add(conv)
            await self.session.flush()

        # 2. Get/Create Student Understanding State
        stmt_state = select(StudentUnderstandingState).where(
            and_(
                StudentUnderstandingState.conversation_id == conv.id,
                StudentUnderstandingState.institution_id == institution_id,
                StudentUnderstandingState.topic_id == req.topic_id
            )
        ).order_by(StudentUnderstandingState.updated_at.desc())
        res_state = await self.session.execute(stmt_state)
        state_record = res_state.scalars().first()

        current_level = state_record.current_level if state_record else "technical"

        # 3. Transition level state
        new_level, response_type = self._determine_next_level(current_level, req.message)

        if not state_record:
            state_record = StudentUnderstandingState(
                conversation_id=conv.id,
                institution_id=institution_id,
                topic_id=req.topic_id,
                current_level=new_level
            )
            self.session.add(state_record)
        else:
            state_record.current_level = new_level

        # 4. RAG Retrieval (Institution + Topic scoped)
        chunks = await retrieve_relevant_chunks(
            session=self.session,
            institution_id=institution_id,
            topic_id=req.topic_id,
            query_text=req.message,
            top_k=3
        )

        grounded = len(chunks) > 0
        grounded_context = "\n".join([c["content"] for c in chunks]) if grounded else ""
        sources = [{"chunk_id": c["chunk_id"], "source_resource_id": c["source_resource_id"]} for c in chunks] if grounded else []

        # 5. Generate AI Adaptive Content
        content, suggested_actions, provider_used, prompt_tokens, completion_tokens, latency_ms = await self._generate_adaptive_response(
            level=new_level,
            rtype=response_type,
            grounded_context=grounded_context,
            topic_id=req.topic_id,
            msg=req.message,
            institution_id=institution_id
        )
        total_tokens = prompt_tokens + completion_tokens

        # 6. Save message
        msg = Message(
            conversation_id=conv.id,
            institution_id=institution_id,
            sender="assistant",
            content=content,
            response_mode=ResponseMode.INSTITUTION_GROUNDED if grounded else ResponseMode.GENERAL,
            provider_used=provider_used,
            tokens_used=total_tokens,
            latency_ms=latency_ms,
        )
        self.session.add(msg)
        await self.session.commit()

        await record_telemetry_event(
            institution_id=institution_id,
            category="ai_assistant",
            action=f"student_{response_type}",
            session=self.session,
            user_id=user_id,
            user_role="student",
            provider_used=provider_used,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            tokens_used=total_tokens,
            latency_ms=latency_ms,
            metadata={"topic_id": req.topic_id, "level": new_level},
        )

        return {
            "conversation_id": conv.id,
            "current_level": new_level,
            "response_type": response_type,
            "content": content,
            "grounded": grounded,
            "sources": sources,
            "suggested_next_actions": suggested_actions
        }

    async def _generate_adaptive_response(
        self,
        level: str,
        rtype: str,
        grounded_context: str,
        topic_id: str,
        msg: str,
        institution_id: str
    ) -> tuple[str, List[str], str, int, int, int]:
        """Generate dynamic adaptive learning content using LLM provider via AIOrchestrator."""
        topic_title = topic_id.replace("topic-", "").replace("-", " ").title()

        prompt = (
            f"You are EduOS Private Adaptive Tutor. The student is asking about '{msg}' in topic '{topic_title}'.\n"
            f"Understanding Level: {level.upper()}.\n"
            f"Response Type: {rtype.upper()}.\n"
            f"Grounding Material: {grounded_context[:400] if grounded_context else 'General curriculum context'}.\n\n"
            f"Instructions based on level/type:\n"
        )

        if rtype == "practice_question":
            prompt += f"- Generate a difficulty-matched practice question at {level} level with a subtle hint. Do not reveal the full answer immediately."
        elif rtype == "example":
            prompt += f"- Provide a clear, concrete worked example at {level} level illustrating '{msg}'."
        elif level == "technical":
            prompt += "- Provide a standard, mathematically/technically rigorous explanation using precise terminology."
        elif level == "simplified":
            prompt += "- Explain with reduced jargon, clearer breakdown, and intuitive concept steps."
        elif level == "beginner":
            prompt += "- Explain using plain everyday language, zero heavy jargon, and clear foundational concepts."
        else: # analogy
            prompt += "- Explain using a creative, vivid real-world analogy."

        ai_req = AIRequest(
            messages=[AIMessage(role="user", content=msg)],
            system_prompt=prompt,
            institution_id=institution_id,
            max_tokens=500
        )

        started_at = time.time()
        generated_text = ""
        provider_used = "nvidia_nim"
        prompt_tokens = 0
        completion_tokens = 0
        latency_ms = None
        try:
            async for chunk in self.orchestrator.generate_stream(ai_req):
                if chunk.text:
                    generated_text += chunk.text
                if chunk.provider_name:
                    provider_used = chunk.provider_name
                if chunk.prompt_tokens:
                    prompt_tokens = max(prompt_tokens, chunk.prompt_tokens)
                if chunk.completion_tokens:
                    completion_tokens = max(completion_tokens, chunk.completion_tokens)
                if chunk.latency_ms:
                    latency_ms = chunk.latency_ms
        except Exception as e:
            logger.warning(f"AI Student generation fallback: {e}")

        if latency_ms is None:
            latency_ms = max(1, int((time.time() - started_at) * 1000))
        if prompt_tokens == 0:
            prompt_tokens = estimate_tokens(prompt) + estimate_tokens(msg)

        # Determine suggested next actions dynamically based on level
        if rtype == "practice_question":
            actions = ["Explain the answer", "Give me another question", "Explain simpler"]
        elif rtype == "example":
            actions = ["Give me a practice question", "Explain simpler", "Go back to standard"]
        elif level == "technical":
            actions = ["I don't understand", "Give me an example", "Give me a practice question"]
        elif level == "simplified":
            actions = ["Still not understanding", "Give me an example", "Practice question"]
        elif level == "beginner":
            actions = ["Give me an analogy", "Give me an example", "Go back to normal"]
        else:
            actions = ["Give me an example", "Practice question", "Reset to normal"]

        if generated_text.strip():
            # Formatting header depending on level/type
            level_label = rtype.replace("_", " ").capitalize() if rtype in ["practice_question", "example"] else f"{level.capitalize()} Explanation"
            formatted_content = f"**{level_label}**:\n{generated_text.strip()}"
            if completion_tokens == 0:
                completion_tokens = estimate_tokens(formatted_content)
            return (formatted_content, actions, provider_used, prompt_tokens, completion_tokens, latency_ms)

        # Dynamic fallback when AI Orchestrator is unconfigured/offline
        if rtype == "practice_question":
            content = (
                f"**Practice Question ({level.capitalize()} Level)**:\n"
                f"How would you apply the core principles of {msg} to solve a standard problem in {topic_title}?\n\n"
                f"*Hint: Consider the main functional components and their step-by-step interactions.*"
            )
        elif rtype == "example":
            content = (
                f"**Worked Example ({level.capitalize()} Level)**:\n"
                f"Consider a step-by-step application of {msg} in {topic_title}.\n"
                f"Step 1: Input data is prepared.\n"
                f"Step 2: {msg} processes the core features.\n"
                f"Step 3: Output result is produced for evaluation."
            )
        elif level == "technical":
            content = (
                f"**Technical Explanation**:\n"
                f"{grounded_context if grounded_context else f'Core theoretical formulation of {msg} in {topic_title}.'} "
                f"Includes mathematical relationships, structural components, and precise domain terminology."
            )
        elif level == "simplified":
            content = (
                f"**Simplified Explanation**:\n"
                f"Breaking down {msg} into essential concepts for {topic_title}. "
                f"Focuses on key functional steps while reducing complex jargon."
            )
        elif level == "beginner":
            content = (
                f"**Beginner-Friendly Explanation**:\n"
                f"An easy, step-by-step overview of {msg} without complicated technical terms."
            )
        else:
            content = (
                f"**Analogy Mode**:\n"
                f"Think of {msg} in {topic_title} like an everyday system where each component works together to achieve the final outcome."
            )

        if completion_tokens == 0:
            completion_tokens = estimate_tokens(content)
        return (content, actions, provider_used, prompt_tokens, completion_tokens, latency_ms)

