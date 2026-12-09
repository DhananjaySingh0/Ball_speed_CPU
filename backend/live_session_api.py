"""
Live Camera session API (web UI): validate the camera setup, then go live.

    POST /api/live/session                      request a live session (409 while another one is open)
    POST /api/live/session/{id}/validation      multipart: file (a setup clip recorded from the camera); runs the
                                                existing setup validation (POST /api/setup-validation)
    GET  /api/live/session/{id}                 state, and the full validation report once it has finished
    POST /api/live/session/{id}/bypass          confirm going live although checks failed (body: confirm, validation_id)
    POST /api/live/session/{id}/activate        AUTHORIZED -> ACTIVE; only then does /ws/live accept this session
    POST /api/live/session/{id}/end             cancel / stop / report a failure (idempotent)

The validation itself is not reimplemented here: the clip goes through the existing setup validation API and the
finished report is read from the existing setup validation manager. See live_session.py for the rules.
"""

from typing import Optional

from fastapi import APIRouter, File, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel

try:
    from . import setup_validation_api
    from .live_session import LiveSessionManager, SessionError, VALIDATING
except ImportError:
    import setup_validation_api
    from live_session import LiveSessionManager, SessionError, VALIDATING

router = APIRouter(prefix="/api/live/session", tags=["Live Camera Session"])

# The validation manager is looked up on every call, so it is always the one the setup validation API uses.
sessions = LiveSessionManager(validation_manager=lambda: setup_validation_api.manager)


class BypassRequest(BaseModel):
    confirm: bool = False
    validation_id: Optional[str] = None


class EndRequest(BaseModel):
    reason: Optional[str] = None      # e.g. "user_cancelled", "user_stopped", "page_closed"
    stage: Optional[str] = None       # set (with message) to report that a step failed
    message: Optional[str] = None


def _error(exc: SessionError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.message, **exc.extra})


@router.post("", status_code=201)
def request_session():
    try:
        return sessions.create()
    except SessionError as exc:
        return _error(exc)


@router.post("/{session_id}/validation", status_code=202)
def submit_setup_clip(session_id: str, file: UploadFile = File(...)):
    try:
        sessions.begin_upload(session_id)
    except SessionError as exc:
        return _error(exc)
    try:
        # the existing endpoint: file type, size limit, one validation at a time (400 / 413 / 409)
        started = setup_validation_api.validate_setup(file)
    except BaseException:
        sessions.abort_upload(session_id)
        raise
    sessions.attach_validation(session_id, started["validation_id"])
    return {"session_id": session_id, "state": VALIDATING, "validation_id": started["validation_id"],
            "job_status": started["job_status"]}


@router.get("/{session_id}")
def session_status(session_id: str):
    try:
        return sessions.get(session_id)
    except SessionError as exc:
        return _error(exc)


@router.post("/{session_id}/bypass")
def bypass_failed_checks(session_id: str, body: BypassRequest):
    try:
        return sessions.bypass(session_id, body.validation_id, body.confirm)
    except SessionError as exc:
        return _error(exc)


@router.post("/{session_id}/activate")
def activate_session(session_id: str):
    try:
        return sessions.activate(session_id)
    except SessionError as exc:
        return _error(exc)


@router.post("/{session_id}/end")
def end_session(session_id: str, body: Optional[EndRequest] = None):
    body = body or EndRequest()
    error = {"stage": body.stage, "message": body.message or "A step of starting live failed."} if body.stage else None
    try:
        return sessions.end(session_id, body.reason, error)
    except SessionError as exc:
        return _error(exc)
