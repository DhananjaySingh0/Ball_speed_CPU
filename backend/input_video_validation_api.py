"""Read side of the automatic input video validation: GET /api/video/validation/{id}.

The validation itself is started by /api/video/upload (backend/app.py), so no client has to remember to ask for it.
"""

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

try:
    from . import setup_validation_api
    from .input_video_validation import InputVideoValidations
except ImportError:                       # run with backend/ on sys.path
    import setup_validation_api
    from input_video_validation import InputVideoValidations

router = APIRouter(prefix="/api/video/validation", tags=["Input Video Validation"])

# One validation engine for the whole application: the one behind /api/setup-validation.
validations = InputVideoValidations(validation_manager=lambda: setup_validation_api.manager)


class StartRequest(BaseModel):
    video_path: str


@router.post("", status_code=202)
def start_input_video_validation(req: StartRequest):
    """Starts the validation of an upload that was held for the low frame rate warning (the user chose Continue).
    The same validation, with the same checks, as one that starts at upload; a repeated call returns the same one."""
    try:
        return validations.start_held(req.video_path)
    except KeyError:
        raise HTTPException(status_code=404, detail="This video is not waiting for a setup validation.")


@router.get("/{validation_request_id}")
def get_input_video_validation(validation_request_id: str):
    """State and complete report (every check, measured vs expected, reasons) of an uploaded video's validation."""
    view = validations.get(validation_request_id)
    if view is None:
        raise HTTPException(status_code=404, detail="Unknown input video validation.")
    return view
