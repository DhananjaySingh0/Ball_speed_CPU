"""
Camera Setup Validation API (web UI).

    POST /api/setup-validation                    multipart: file (the dedicated setup test video)
    GET  /api/setup-validation/status             latest setup status (READY / NOT_READY / ...)
    GET  /api/setup-validation/{id}               progress, then the full validation report
    GET  /api/setup-validation/{id}/preview       diagnostic image

Separate from speed analysis: these routes accept only an uploaded setup test video (there is no
way to point them at an analysed bowling video), and no analysis route calls them.
"""

import os

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

try:
    from .setup_validation_service import SetupValidationManager, ValidationBusy
except ImportError:
    from setup_validation_service import SetupValidationManager, ValidationBusy

router = APIRouter(prefix="/api/setup-validation", tags=["Camera Setup Validation"])
manager = SetupValidationManager()

_VIDEO_EXTENSIONS = (".mp4", ".mov", ".avi", ".webm")


@router.post("", status_code=202)
def validate_setup(file: UploadFile = File(...)):
    name = os.path.basename(file.filename or "")
    if os.path.splitext(name)[1].lower() not in _VIDEO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Upload an MP4, MOV, AVI or WEBM setup test video.")
    limit = int(os.getenv("MAX_UPLOAD_SIZE_MB", "500")) * 1024 * 1024
    try:
        validation_id = manager.start(name, file.file, limit)
    except ValidationBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except OverflowError as exc:
        raise HTTPException(status_code=413, detail=str(exc))
    return {"validation_id": validation_id, "job_status": "PROCESSING"}


@router.get("/status")
def setup_status():
    return manager.status()


@router.get("/{validation_id}")
def validation_report(validation_id: str):
    report = manager.report(validation_id)
    if report is None:
        raise HTTPException(status_code=404, detail="Unknown validation_id.")
    return report


@router.get("/{validation_id}/preview")
def validation_preview(validation_id: str):
    path = manager.preview_path(validation_id)
    if path is None:
        raise HTTPException(status_code=404, detail="No diagnostic preview for this validation.")
    return FileResponse(path, media_type="image/jpeg")
