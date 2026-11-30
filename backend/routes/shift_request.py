
# routes/shift_request.py

# pyrefly: ignore [missing-import]
from utils.compat import Blueprint, request, jsonify
from utils.jwt_helper import jwt_required, get_jwt_identity
from models.user import User

from datetime import datetime, timedelta
# pyrefly: ignore [missing-import]
from models.attendance import Attendance
# pyrefly: ignore [missing-import]
from models.database import db
# pyrefly: ignore [missing-import]
from models.shift_request import ShiftRequest
# pyrefly: ignore [missing-import]
from models.employee import Employee
# pyrefly: ignore [missing-import]
from models.notification import Notification
# pyrefly: ignore [missing-import]
from sqlalchemy import func
from utils.uploads import get_upload_path, ensure_upload_dir

shift_bp = Blueprint(
    "shift_bp",
    __name__
)

# ---------------------------------------------------------------------------
# Redis cache for GET /api/shifts/ (all shift/WFH/ODW requests).
# Invalidation hooks SQLAlchemy session so ANY commit touching ShiftRequest
# clears the cache immediately.
# ---------------------------------------------------------------------------
from sqlalchemy import event as _sa_event
from utils.redis_client import cache_get_json, cache_set_json, cache_delete

SHIFTS_ALL_CACHE_KEY = "peoplehub:api:shifts:all:v1"
SHIFTS_ALL_CACHE_TTL = 30  # seconds


def invalidate_shifts_cache():
    cache_delete(SHIFTS_ALL_CACHE_KEY)


def _mark_shift_changes(session, flush_context):
    for obj in list(session.new) + list(session.dirty) + list(session.deleted):
        if isinstance(obj, ShiftRequest):
            session.info["shifts_changed"] = True
            return


def _invalidate_shifts_after_commit(session):
    if session.info.pop("shifts_changed", False):
        invalidate_shifts_cache()


def _clear_shifts_flag_after_rollback(session):
    session.info.pop("shifts_changed", None)


_shift_session_factory = db.session.session_factory
if not _sa_event.contains(_shift_session_factory, "after_flush", _mark_shift_changes):
    _sa_event.listen(_shift_session_factory, "after_flush", _mark_shift_changes)
    _sa_event.listen(_shift_session_factory, "after_commit", _invalidate_shifts_after_commit)
    _sa_event.listen(_shift_session_factory, "after_rollback", _clear_shifts_flag_after_rollback)

def init_db_columns():
    try:
        from sqlalchemy import text
        with db.engine.begin() as conn:
            try:
                conn.execute(text("ALTER TABLE shift_requests ADD COLUMN IF NOT EXISTS supportive_document TEXT"))
            except Exception:
                pass
    except Exception as e:
        print("Error checking/adding column to shift_requests:", e)

init_db_columns()


# ==========================================
# APPLY SHIFT REQUEST
# ==========================================
@shift_bp.route("/", methods=["POST"])
def apply_shift():
    try:
        # Check if form-data or JSON
        content_type = request.headers.get("content-type")
        if content_type and "multipart/form-data" in content_type:
            data = request.form.to_dict()
            file = request.files.get("supportive_document")
        else:
            data = request.get_json()
            file = None


        # Check if user has an approved leave request that overlaps with the shift request dates
        from models.leave import LeaveRequest
        from sqlalchemy import or_

        req_from = datetime.strptime(data["from_date"], "%Y-%m-%d").date()
        req_to = datetime.strptime(data["to_date"], "%Y-%m-%d").date()

        # Check if requested shift timing is in the past
        from zoneinfo import ZoneInfo
        ist_now = datetime.now(ZoneInfo("Asia/Kolkata"))
        ist_today = ist_now.date()

        if req_from < ist_today and data.get("request_type") != "One Day Wages":
            return jsonify({
                "success": False,
                "message": "Cannot apply for a shift change for a past date."
            }), 400

        emp_code = str(data.get("employee_id") or "").strip()
        employee = Employee.query.filter(Employee.employee_id == emp_code).first()
        if not employee:
            try:
                employee = Employee.query.get(int(emp_code))
            except (ValueError, TypeError):
                pass

        if req_from == ist_today and data.get("request_type") != "One Day Wages":
            # Check if employee already checked in today
            resolved_user_id = employee.user_id if employee else emp_id
            attendance = Attendance.query.filter_by(
                user_id=resolved_user_id,
                attendance_date=ist_today
            ).first()

            if attendance and (attendance.check_in is not None or attendance.card_check_in is not None):
                return jsonify({
                    "success": False,
                    "message": "Cannot apply for today's shift/WFH request because you have already checked in today."
                }), 400

        # Check if auto_approve is requested for a Flexible or PM employee
        is_auto_approve_requested = (data.get("auto_approve") is True or str(data.get("auto_approve", "")).lower() == "true")
        emp_mode_str = (employee.work_mode or "").strip().lower() if employee else ""
        is_flexible_employee = bool(employee and emp_mode_str in ("flexible", "pm", "hybrid"))
        is_flexible_auto_approve = is_auto_approve_requested and is_flexible_employee

        is_incoming_overtime_odw = (data.get("request_type") == "One Day Wages") and ("Overtime Compensation" in (data.get("reason") or "") or "Day(s) ODW" in (data.get("requested_shift") or ""))

        if employee:
            if not is_incoming_overtime_odw:
                overlapping_leave = LeaveRequest.query.filter(
                    LeaveRequest.employee_id == employee.employee_id,
                    LeaveRequest.status == "Approved",
                    LeaveRequest.request_type == "Leave",
                    LeaveRequest.from_date <= req_to,
                    LeaveRequest.to_date >= req_from,
                    ((LeaveRequest.total_days > 0.5) | (LeaveRequest.total_days.is_(None)))
                ).first()
                
                if overlapping_leave:
                    return jsonify({
                        "success": False,
                        "message": f"Cannot apply for shift change/WFH. You have an approved full-day leave from {overlapping_leave.from_date} to {overlapping_leave.to_date}."
                    }), 400

            # Check for existing approved Shift/WFH/Office requests in the date range
            if data.get("request_type") == "One Day Wages":
                # For TODAY: An employee must have already checked in AND checked out before applying for standard One Day Wages
                if (not is_incoming_overtime_odw) and (req_from == ist_today or req_to == ist_today):
                    resolved_user_id = employee.user_id if employee else emp_id
                    today_att = Attendance.query.filter_by(
                        user_id=resolved_user_id,
                        attendance_date=ist_today
                    ).first()

                    has_check_in = bool(today_att and (today_att.check_in is not None or today_att.card_check_in is not None))
                    has_check_out = bool(today_att and (today_att.check_out is not None or today_att.card_check_out is not None))

                    if not has_check_in:
                        return jsonify({
                            "success": False,
                            "message": "You cannot apply for One Day Wages today without checking in. Please complete your shift and check out first."
                        }), 400

                    if not has_check_out:
                        return jsonify({
                            "success": False,
                            "message": "You are currently checked in. Please check out at the end of your shift before applying for One Day Wages."
                        }), 400

                # Check for existing One Day Wages request for these dates
                # Distinguish between Overtime ODW Benefit (covers whole cycle) and standard Single-Day Weekend/Holiday ODW
                is_incoming_overtime_odw = "Overtime Compensation" in (data.get("reason") or "") or "Day(s) ODW" in (data.get("requested_shift") or "")
                
                existing_odw_all = ShiftRequest.query.filter(
                    ShiftRequest.employee_id == employee.employee_id,
                    ShiftRequest.request_type == "One Day Wages",
                    ShiftRequest.status.in_(["Pending", "Approved"]),
                    ShiftRequest.from_date <= req_to,
                    ShiftRequest.to_date >= req_from
                ).all()

                for existing_odw in existing_odw_all:
                    is_existing_overtime = "Overtime Compensation" in (existing_odw.reason or "") or "Day(s) ODW" in (existing_odw.requested_shift or "")
                    
                    if is_incoming_overtime_odw:
                        if is_existing_overtime:
                            if existing_odw.status == "Pending":
                                return jsonify({
                                    "success": False,
                                    "message": f"You already have a Pending Overtime Compensation claim for this payroll cycle ({existing_odw.from_date} to {existing_odw.to_date}). Please wait for your manager to review it."
                                }), 400
                            elif existing_odw.status == "Approved":
                                # Check if any of the incoming selected dates were already approved
                                import re
                                already_approved_ot_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', existing_odw.reason or ''))
                                incoming_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', data.get("reason") or ''))
                                overlapping_approved = incoming_dates.intersection(already_approved_ot_dates)
                                if overlapping_approved:
                                    return jsonify({
                                        "success": False,
                                        "message": f"The date(s) {', '.join(sorted(overlapping_approved))} are already approved under an earlier Overtime ODW claim. You can only apply for new, unapproved 12-hour dates."
                                    }), 400
                    else:
                        # Standard single-day weekend/holiday ODW application
                        if not is_existing_overtime:
                            # Conflict with another standard ODW on the same date
                            return jsonify({
                                "success": False,
                                "message": f"You already have a {existing_odw.status} One Day Wages request for {existing_odw.from_date}. You cannot submit another request for the same date."
                            }), 400
                        else:
                            # It's an Overtime ODW benefit - check if this specific date was approved/claimed as a 12-hour day
                            import re
                            ot_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', existing_odw.reason or ''))
                            # Check if req_from or req_to matches any of the approved 12-hour overtime dates
                            curr = req_from
                            has_conflict = False
                            while curr <= req_to:
                                if str(curr) in ot_dates:
                                    has_conflict = True
                                    break
                                curr += timedelta(days=1)
                            if has_conflict:
                                return jsonify({
                                    "success": False,
                                    "message": f"The date {curr} is already approved/credited under Overtime ODW Compensation ({existing_odw.status}). You cannot claim weekend/holiday One Day Wages for this date."
                                }), 400
            else:
                new_req_type = data.get("request_type")
                if new_req_type == "Shift":
                    category_filter = ShiftRequest.request_type == "Shift"
                else:
                    category_filter = ShiftRequest.request_type.in_(["WFH", "Office"])

                # Block if a Pending request already exists for the same date range & type
                existing_pending_request = ShiftRequest.query.filter(
                    ShiftRequest.employee_id == employee.employee_id,
                    ShiftRequest.status == "Pending",
                    category_filter,
                    ShiftRequest.from_date <= req_to,
                    ShiftRequest.to_date >= req_from
                ).first()

                if existing_pending_request:
                    req_label = existing_pending_request.request_type or "Shift/WFH"
                    return jsonify({
                        "success": False,
                        "message": f"You already have a Pending {req_label} request for {existing_pending_request.from_date}. Please wait for it to be approved or rejected before submitting a new one."
                    }), 400

                existing_approved_request = ShiftRequest.query.filter(
                    ShiftRequest.employee_id == employee.employee_id,
                    ShiftRequest.status == "Approved",
                    category_filter,
                    ShiftRequest.from_date <= req_to,
                    ShiftRequest.to_date >= req_from
                ).first()

                if existing_approved_request:
                    if is_flexible_auto_approve:
                        # For Flexible employee check-in, seamlessly update existing approved record for today
                        if data.get("requested_shift"):
                            existing_approved_request.requested_shift = data.get("requested_shift")
                        if data.get("requested_work_mode"):
                            existing_approved_request.requested_work_mode = data.get("requested_work_mode")
                        if data.get("request_type"):
                            existing_approved_request.request_type = data.get("request_type")
                        existing_approved_request.reason = data.get("reason") or "Flexible mode check-in for today."
                        existing_approved_request.approved_by = "Auto-Approved (Flexible Mode)"
                        existing_approved_request.approved_at = datetime.utcnow()
                        if employee:
                            curr_attendance = Attendance.query.filter_by(
                                user_id=employee.user_id,
                                attendance_date=existing_approved_request.from_date
                            ).first()
                            if curr_attendance:
                                if data.get("requested_shift"):
                                    curr_attendance.shift_timing = data.get("requested_shift")
                                if data.get("requested_work_mode"):
                                    curr_attendance.work_mode = data.get("requested_work_mode")

                        db.session.commit()

                        try:
                            from extensions import socketio
                            socketio.emit("shift_update", existing_approved_request.to_dict())
                        except Exception as socket_err:
                            print("Failed to emit shift socket:", str(socket_err))

                        return jsonify({
                            "success": True,
                            "message": "Today's flexible attendance mode updated successfully",
                            "data": existing_approved_request.to_dict()
                        }), 200
                    else:
                        req_label = existing_approved_request.request_type or "Shift/WFH"
                        return jsonify({
                            "success": False,
                            "message": f"An approved {req_label} request already exists from {existing_approved_request.from_date} to {existing_approved_request.to_date}. Please cancel the active approved request first before applying for a new {req_label.lower()}."
                        }), 400

        # Check if supportive_document was uploaded
        supportive_document_path = None
        if file:
            filename = file.filename
            if filename:
                import os
                ext = os.path.splitext(filename)[1].lower() or ".pdf"
                # Save to the persistent Docker volume via centralized helper
                target_dir = ensure_upload_dir("shift_requests")
                timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                target_filename = f"shift_req_{employee.employee_id if employee else emp_code}_{timestamp}{ext}"
                target_path = os.path.join(target_dir, target_filename)
                file.save(target_path)
                supportive_document_path = f"shift_requests/{target_filename}"

        shift_status = "Approved" if is_flexible_auto_approve else "Pending"
        shift_approved_by = "Auto-Approved (Flexible Mode)" if is_flexible_auto_approve else None
        shift_approved_at = datetime.utcnow() if is_flexible_auto_approve else None
        shift_comment = "Auto-approved via Flexible Check-In" if is_flexible_auto_approve else None

        shift_request = ShiftRequest(
            employee_id=employee.employee_id if employee and employee.employee_id else emp_code,
            employee_name=data["employee_name"],
            current_shift=data.get("current_shift"),
            requested_shift=data.get("requested_shift"),
            current_work_mode=data.get("current_work_mode"),
            requested_work_mode=data.get("requested_work_mode"),

            # Required because your DB has shift_date NOT NULL
            shift_date=datetime.strptime(
                data["from_date"],
                "%Y-%m-%d"
            ).date(),

            request_type=data.get("request_type", "Shift"),

            from_date=datetime.strptime(
                data["from_date"],
                "%Y-%m-%d"
            ).date(),

            to_date=datetime.strptime(
                data["to_date"],
                "%Y-%m-%d"
            ).date(),

            reason=data["reason"],
            reporting_manager=data["reporting_manager"],
            supportive_document=supportive_document_path,

            status=shift_status,
            approved_by=shift_approved_by,
            approved_at=shift_approved_at,
            manager_comment=shift_comment
        )

        db.session.add(shift_request)
        db.session.flush()

        if is_flexible_auto_approve and employee:
            curr_attendance = Attendance.query.filter_by(
                user_id=employee.user_id,
                attendance_date=shift_request.from_date
            ).first()
            if curr_attendance:
                if shift_request.requested_shift:
                    curr_attendance.shift_timing = shift_request.requested_shift
                if shift_request.requested_work_mode:
                    curr_attendance.work_mode = shift_request.requested_work_mode

        # Manager notifications & emails are skipped for flexible mode auto-approvals
        if not is_flexible_auto_approve:
            notification = Notification(
                receiver_name=shift_request.reporting_manager,
                title="New Shift Request",
                message=f"{shift_request.employee_name} submitted a shift request.",
                is_read=False
            )
            db.session.add(notification)

        db.session.commit()

        # Send manager notification email ONLY if not auto-approved
        if not is_flexible_auto_approve:
            try:
                from services.request_email_service import send_manager_request_email
                send_manager_request_email(shift_request, shift_request.request_type)
            except Exception as email_err:
                print("Failed to send manager request email:", str(email_err))

        # Emit shift_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            socketio.emit("shift_update", shift_request.to_dict())
        except Exception as socket_err:
            print("Failed to emit shift socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Today's flexible attendance mode confirmed" if is_flexible_auto_approve else "Shift Request Submitted Successfully",
            "data": shift_request.to_dict()
        }), 201

    except Exception as e:
        db.session.rollback()

        import traceback
        traceback.print_exc()

        return jsonify({
            "success": False,
            "message": str(e)
        }), 500


# ==========================================
# GET ALL SHIFT REQUESTS
# ==========================================
@shift_bp.route(
    "/",
    methods=["GET"]
)
def get_shift_requests():
    try:
        fresh = request.args.get("fresh") == "true"
        if not fresh:
            cached = cache_get_json(SHIFTS_ALL_CACHE_KEY)
            if cached is not None:
                return jsonify(cached), 200

        shift_requests = ShiftRequest.query.order_by(ShiftRequest.id.desc()).all()
        result = [item.to_dict() for item in shift_requests]
        cache_set_json(SHIFTS_ALL_CACHE_KEY, result, SHIFTS_ALL_CACHE_TTL)
        return jsonify(result), 200
    except Exception as e:
        return jsonify({"success": False, "message": str(e)}), 500


# ==========================================
# GET EMPLOYEE REQUESTS
# ==========================================
@shift_bp.route(
    "/employee/<employee_id>",
    methods=["GET"]
)
def get_employee_requests(
    employee_id
):
    from models.employee import Employee
    emp_code = str(employee_id).strip()
    emp = Employee.query.filter(Employee.employee_id == emp_code).first()
    if not emp:
        try:
            emp = Employee.query.get(int(emp_code))
        except (ValueError, TypeError):
            pass

    if not emp:
        return jsonify([])

    shift_requests = ShiftRequest.query.filter(
        ShiftRequest.employee_id == emp.employee_id
    ).order_by(
        ShiftRequest.id.desc()
    ).all()

    return jsonify([
        item.to_dict()
        for item in shift_requests
    ])


# ==========================================
# GET MANAGER APPROVAL REQUESTS
# ==========================================
@shift_bp.route("/approvals/<manager_name>", methods=["GET"])
def get_shift_approvals(manager_name):

    manager_full_name = manager_name.strip()
    from routes.employees import get_all_employees_cached, get_all_reporting_employees_recursive, is_manager_match
    all_employees = [e for e in get_all_employees_cached() if e.is_active != False]
    reporting_employees = get_all_reporting_employees_recursive(manager_full_name, all_employees)

    reporting_names = {" ".join(f"{e.first_name} {e.last_name}".lower().split()) for e in reporting_employees}
    reporting_names.add(" ".join(manager_full_name.lower().split()))

    reporting_emp_ids = set()
    for e in reporting_employees:
        if e.employee_id:
            reporting_emp_ids.add(str(e.employee_id).strip().lower())

    shifts = ShiftRequest.query.order_by(
        ShiftRequest.id.desc()
    ).all()

    shifts = [
        s for s in shifts
        if (s.reporting_manager and " ".join(s.reporting_manager.lower().split()) in reporting_names) or
           (str(s.employee_id or "").strip() in reporting_emp_ids)
    ]

    return jsonify([
    {
        "id": shift.id,
        "employee_id": shift.employee_id,
        "employee_name": shift.employee_name,
        "reporting_manager": shift.reporting_manager,
        "current_shift": shift.current_shift,
        "requested_shift": shift.requested_shift,
        "request_type": shift.request_type,
        "from_date": shift.from_date.isoformat() if shift.from_date else None,
        "to_date": shift.to_date.isoformat() if shift.to_date else None,
        "reason": shift.reason,
        "status": shift.status
    }
    for shift in shifts
])


# Helper to clean up attendance on rejection or cancellation of One Day Wages
def cleanup_attendance_for_rejected_or_cancelled_wages(shift_request):
    if shift_request.request_type != "One Day Wages":
        return
    # If this is an Overtime Compensation ODW benefit, attendance remains intact Present
    if "Overtime Compensation" in (shift_request.reason or "") or "Day(s) ODW" in (shift_request.requested_shift or ""):
        return

    emp_code = str(shift_request.employee_id).strip()
    employee = Employee.query.filter(Employee.employee_id == emp_code).first()
    if not employee:
        try:
            employee = Employee.query.get(int(emp_code))
        except (ValueError, TypeError):
            pass
    resolved_user_id = employee.user_id if employee else None
    
    target_date = shift_request.from_date or shift_request.shift_date
    if not target_date:
        return
        
    attendance = Attendance.query.filter_by(
        user_id=resolved_user_id,
        attendance_date=target_date
    ).first()
    
    if attendance:
        try:
            from datetime import time, datetime
            from_hour, from_minute = map(int, (shift_request.current_shift or "09:00").split(":"))
            to_hour, to_minute = map(int, (shift_request.requested_shift or "18:00").split(":"))
            default_in = datetime.combine(target_date, time(from_hour, from_minute))
            default_out = datetime.combine(target_date, time(to_hour, to_minute))
        except Exception:
            default_in = None
            default_out = None
            
        is_real_check_in = (attendance.check_in is not None and attendance.check_in != default_in) or (attendance.card_check_in is not None)
        
        if not is_real_check_in:
            db.session.delete(attendance)
        else:
            attendance.manager_status = None
            attendance.status = None


# ==========================================
# APPROVE SHIFT REQUEST
# ==========================================
@shift_bp.route("/approve/<int:id>", methods=["PUT"])
def approve_shift(id):
    try:
        shift = ShiftRequest.query.get(id)

        if not shift:
            return jsonify({
                "success": False,
                "message": "Shift Request Not Found"
            }), 404

        # Prevent double approval/rejection
        if shift.status != "Pending":
            return jsonify({
                "success": False,
                "message": f"Shift Request already {shift.status.lower()}"
            }), 400

        # Resolve user_id dynamically
        emp_code = str(shift.employee_id).strip()
        employee = Employee.query.filter(Employee.employee_id == emp_code).first()
        if not employee:
            try:
                employee = Employee.query.get(int(emp_code))
            except (ValueError, TypeError):
                pass
        resolved_user_id = employee.user_id if employee else None

        from datetime import timedelta
        from models.attendance import Attendance

        start_date = shift.from_date or shift.shift_date
        end_date = shift.to_date or start_date

        if shift.request_type == "One Day Wages":
            # If this is an Overtime Compensation ODW benefit (12-hour tiered policy),
            # DO NOT overwrite or modify daily attendance records - attendance remains Present!
            is_overtime_odw = "Overtime Compensation" in (shift.reason or "") or "Day(s) ODW" in (shift.requested_shift or "")
            if not is_overtime_odw and start_date:
                current_date = start_date
                while current_date <= end_date:
                    attendance = Attendance.query.filter_by(
                        user_id=resolved_user_id,
                        attendance_date=current_date
                    ).first()

                    # Calculate total hours and parse times
                    try:
                        from datetime import time
                        from_hour, from_minute = map(int, (shift.current_shift or "09:00").split(":"))
                        to_hour, to_minute = map(int, (shift.requested_shift or "18:00").split(":"))
                        
                        check_in_dt = datetime.combine(current_date, time(from_hour, from_minute))
                        check_out_dt = datetime.combine(current_date, time(to_hour, to_minute))
                        
                        tdelta = check_out_dt - check_in_dt
                        total_hrs = max(0.0, tdelta.total_seconds() / 3600.0)
                    except Exception as parse_err:
                        print("Error parsing One Day Wages times:", str(parse_err))
                        from datetime import time
                        check_in_dt = datetime.combine(current_date, time(9, 0))
                        check_out_dt = datetime.combine(current_date, time(18, 0))
                        total_hrs = 9.0

                    if not attendance:
                        attendance = Attendance(
                            user_id=resolved_user_id,
                            attendance_date=current_date,
                            shift_timing=employee.shift_timing if employee else "General Shift"
                        )
                        db.session.add(attendance)

                    if attendance.check_in is None:
                        attendance.check_in = check_in_dt
                        attendance.check_out = check_out_dt
                        attendance.total_hours = total_hrs
                        if total_hrs >= 7.0:
                            attendance.status = "Present"
                        else:
                            attendance.status = "Half Day"
                    
                    attendance.manager_status = "Approved"

                    current_date += timedelta(days=1)
        else:
            if start_date:
                current_date = start_date
                while current_date <= end_date:
                    attendance = Attendance.query.filter_by(
                        user_id=resolved_user_id,
                        attendance_date=current_date
                    ).first()

                    if attendance:
                        if shift.requested_shift:
                            attendance.shift_timing = shift.requested_shift
                        if shift.requested_work_mode:
                            attendance.work_mode = shift.requested_work_mode
                            if shift.requested_work_mode == "WFH" and attendance.status == "Absent":
                                attendance.status = "Present"

                    current_date += timedelta(days=1)

        # If manager customized approved days/shift in payload
        from utils.compat import request
        payload = request.get_json(silent=True) or {}
        if payload.get("approved_shift"):
            shift.requested_shift = payload.get("approved_shift")
        if payload.get("approved_reason"):
            shift.reason = payload.get("approved_reason")

        shift.status = "Approved"
        shift.approved_by = shift.reporting_manager or "Manager"
        shift.approved_at = datetime.utcnow()

        # Delete any pending "New Shift Request" notifications for this shift
        try:
            Notification.query.filter(
                Notification.title == "New Shift Request",
                Notification.message.like(f"%{shift.employee_name} submitted a shift request.%")
            ).delete(synchronize_session=False)
        except Exception as delete_err:
            print("Failed to delete new shift request notification:", str(delete_err))

        notification = Notification(
            receiver_name=shift.employee_name,
            title=f"Shift Request Approved",
            message="Your shift request has been approved.",
            is_read=False
        )

        db.session.add(notification)
        db.session.commit()

        # Send Notification Email to Employee
        if employee:
            try:
                from services.request_email_service import send_employee_status_email
                send_employee_status_email(shift, employee, "Approved", shift.request_type)
            except Exception as email_err:
                print("Failed to send employee status email:", str(email_err))

        # Emit shift_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            socketio.emit("shift_update", shift.to_dict())
        except Exception as socket_err:
            print("Failed to emit shift socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Shift Approved Successfully"
        })

    except Exception as e:
        db.session.rollback()

        return jsonify({
            "success": False,
            "message": str(e)
        }), 500


# ==========================================
# REJECT SHIFT REQUEST
# ==========================================
@shift_bp.route(
    "/reject/<int:id>",
    methods=["PUT"]
)
def reject_shift(id):

    try:

        shift = ShiftRequest.query.get(id)

        if not shift:
            return jsonify({
                "success": False,
                "message": "Shift Request Not Found"
            }), 404

        # Prevent double approval/rejection
        if shift.status != "Pending":
            return jsonify({
                "success": False,
                "message": f"Shift Request already {shift.status.lower()}"
            }), 400

        emp_code = str(shift.employee_id).strip()
        employee = Employee.query.filter(Employee.employee_id == emp_code).first()
        if not employee:
            try:
                employee = Employee.query.get(int(emp_code))
            except (ValueError, TypeError):
                pass

        shift.status = "Rejected"
        shift.rejected_by = shift.reporting_manager or "Manager"
        shift.rejected_at = datetime.utcnow()
        cleanup_attendance_for_rejected_or_cancelled_wages(shift)

        # Delete any pending "New Shift Request" notifications for this shift
        try:
            Notification.query.filter(
                Notification.title == "New Shift Request",
                Notification.message.like(f"%{shift.employee_name} submitted a shift request.%")
            ).delete(synchronize_session=False)
        except Exception as delete_err:
            print("Failed to delete new shift request notification:", str(delete_err))

        notification = Notification(
            receiver_name=shift.employee_name,
            title="Shift Request Rejected",
            message="Your shift request has been rejected.",
            is_read=False
        )

        db.session.add(notification)
        db.session.commit()

        # Send Notification Email to Employee
        if employee:
            try:
                from services.request_email_service import send_employee_status_email
                send_employee_status_email(shift, employee, "Rejected", shift.request_type)
            except Exception as email_err:
                print("Failed to send employee status email:", str(email_err))

        # Emit shift_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            socketio.emit("shift_update", shift.to_dict())
        except Exception as socket_err:
            print("Failed to emit shift socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Shift Rejected Successfully"
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "message": str(e)
        }), 500


# ==========================================
# GET SINGLE REQUEST
# ==========================================
@shift_bp.route(
    "/<int:id>",
    methods=["GET"]
)
def get_single_request(id):

    shift = ShiftRequest.query.get(id)

    if not shift:

        return jsonify({
            "success": False,
            "message":
            "Shift Request Not Found"
        }), 404

    return jsonify(
        shift.to_dict()
    )


# ==========================================
# CANCEL REQUEST
# ==========================================
@shift_bp.route(
    "/cancel/<int:id>",
    methods=["PUT"]
)
def cancel_request(id):
    try:
        shift = ShiftRequest.query.get(id)
        if not shift:
            return jsonify({
                "success": False,
                "message": "Shift Request Not Found"
            }), 404
            
        from zoneinfo import ZoneInfo
        from datetime import datetime
        


        shift.status = "Cancelled"
        cleanup_attendance_for_rejected_or_cancelled_wages(shift)
        db.session.commit()

        try:
            from extensions import socketio
            socketio.emit("shift_update", shift.to_dict())
        except Exception as socket_err:
            print("Failed to emit shift socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Shift Cancelled Successfully"
        })

    except Exception as e:
        db.session.rollback()
        return jsonify({
            "success": False,
            "message": str(e)
        }), 500

# ==========================================
# DELETE REQUEST
# ==========================================
@shift_bp.route(
    "/delete/<int:id>",
    methods=["DELETE"]
)
def delete_request(id):

    try:

        shift = ShiftRequest.query.get(id)

        if not shift:

            return jsonify({
                "success": False,
                "message":
                "Shift Request Not Found"
            }), 404

        db.session.delete(
            shift
        )

        db.session.commit()

        # Emit shift_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            socketio.emit("shift_update", {"id": id, "action": "delete"})
        except Exception as socket_err:
            print("Failed to emit shift socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Shift Request Deleted Successfully"
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "message": str(e)
        }), 500


# ==========================================
# GET SHIFT OPTIONS
# ==========================================
@shift_bp.route("/<int:id>/overtime-days", methods=["GET"])
def get_shift_overtime_days(id):
    """
    Returns breakdown of 12-hour days associated with an Overtime ODW shift request.
    Extracts dates from shift.reason or queries attendance records between cycle dates.
    """
    try:
        import re
        from datetime import datetime
        from models.attendance import Attendance
        from models.employee import Employee

        shift = ShiftRequest.query.get(id)
        if not shift:
            return jsonify({"success": False, "message": "Request not found"}), 404

        emp_code = str(shift.employee_id).strip()
        employee = Employee.query.filter(Employee.employee_id == emp_code).first()
        if not employee:
            try:
                employee = Employee.query.get(int(emp_code))
            except (ValueError, TypeError):
                pass

        resolved_user_id = employee.user_id if employee else None

        # Try to extract explicit dates from reason: (YYYY-MM-DD, ...) in payroll cycle
        reason_text = shift.reason or ''
        paren_match = re.search(r'\(([\d\-,\s]+)\)\s+in\s+payroll\s+cycle', reason_text)
        if paren_match:
            matched_dates = [d.strip() for d in paren_match.group(1).split(',') if d.strip()]
        else:
            all_found = re.findall(r'\b\d{4}-\d{2}-\d{2}\b', reason_text)
            matched_dates = all_found[:-2] if len(all_found) > 2 else all_found
        # If dates are in the reason, fetch attendance for those specific dates
        records = []
        if resolved_user_id and matched_dates:
            from datetime import date
            parsed_dates = []
            for ds in matched_dates:
                try:
                    parsed_dates.append(datetime.strptime(ds, "%Y-%m-%d").date())
                except Exception:
                    pass
            if parsed_dates:
                records = Attendance.query.filter(
                    Attendance.user_id == resolved_user_id,
                    Attendance.attendance_date.in_(parsed_dates)
                ).order_by(Attendance.attendance_date.asc()).all()
        elif resolved_user_id and shift.from_date and shift.to_date:
            # Fallback to query cycle records >= 12.0 hours (net, gross, or biometric card)
            all_cycle_records = Attendance.query.filter(
                Attendance.user_id == resolved_user_id,
                Attendance.attendance_date >= shift.from_date,
                Attendance.attendance_date <= shift.to_date,
            ).order_by(Attendance.attendance_date.asc()).all()
            records = []
            for att in all_cycle_records:
                net_hrs = float(att.total_hours or 0.0)
                gross_hrs = (att.check_out - att.check_in).total_seconds() / 3600.0 if (att.check_in and att.check_out) else 0.0
                card_hrs = float(att.card_working_hours or 0.0)
                if max(net_hrs, gross_hrs, card_hrs) >= 12.0:
                    records.append(att)

        days_list = []
        for att in records:
            ci = att.check_in.strftime("%I:%M %p") if att.check_in else ""
            co = att.check_out.strftime("%I:%M %p") if att.check_out else ""
            hrs = round(att.total_hours or 0.0, 2)
            days_list.append({
                "date": str(att.attendance_date),
                "total_hours": hrs,
                "check_in": ci,
                "check_out": co,
                "status": att.status or "Present"
            })

        return jsonify({
            "success": True,
            "request_id": shift.id,
            "employee_id": shift.employee_id,
            "employee_name": shift.employee_name,
            "requested_shift": shift.requested_shift,
            "reason": shift.reason,
            "status": shift.status,
            "from_date": str(shift.from_date) if shift.from_date else None,
            "to_date": str(shift.to_date) if shift.to_date else None,
            "days_count": len(days_list),
            "days": days_list
        }), 200
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"success": False, "error": str(e)}), 500

@shift_bp.route("/options", methods=["GET"])
def get_shift_options():
    try:
        # Standard shifts
        default_shifts = ["General Shift", "First Shift", "Second Shift", "Night Shift"]
        shifts_set = set(default_shifts)

        # Pull distinct shift_timing from Employee table
        emp_shifts = db.session.query(Employee.shift_timing).distinct().all()
        for s in emp_shifts:
            val = s[0]
            if val and val.strip():
                val_clean = val.strip()
                if ":" not in val_clean and val_clean.upper() not in ("WFH", "OFFICE", "WORK FROM HOME", "WORK FROM OFFICE", "ONE DAY WAGES") and "ODW" not in val_clean.upper() and "WAGES" not in val_clean.upper():
                    shifts_set.add(val_clean)

        # Pull distinct requested_shift from ShiftRequest table
        req_shifts = db.session.query(ShiftRequest.requested_shift).distinct().all()
        for s in req_shifts:
            val = s[0]
            if val and val.strip():
                val_clean = val.strip()
                if ":" not in val_clean and val_clean.upper() not in ("WFH", "OFFICE", "WORK FROM HOME", "WORK FROM OFFICE", "ONE DAY WAGES") and "ODW" not in val_clean.upper() and "WAGES" not in val_clean.upper():
                    shifts_set.add(val_clean)

        return jsonify(sorted(list(shifts_set)))
    except Exception as e:
        return jsonify(["General Shift", "First Shift", "Second Shift", "Night Shift"])


# ==========================================
# EFFECTIVE SHIFT FOR TODAY (Sidebar use)
# ==========================================
@shift_bp.route("/effective-today/<employee_id>", methods=["GET"])
def get_effective_shift_today(employee_id):
    """
    Return the employee's effective shift for today.
    Priority: approved ShiftRequest covering today > permanent shift_timing.
    Also returns is_wfh and is_permanent_wfh flags.
    """
    try:
        from datetime import date
        from zoneinfo import ZoneInfo
        today = datetime.now(ZoneInfo("Asia/Kolkata")).date()

        emp_code = str(employee_id).strip()
        emp = Employee.query.filter(Employee.employee_id == emp_code).first()
        if not emp:
            try:
                emp = Employee.query.get(int(emp_code))
            except (ValueError, TypeError):
                pass
        if not emp:
            return jsonify({"error": "Employee not found"}), 404

        permanent_shift = (emp.shift_timing or "General Shift").strip()
        is_permanent_wfh = (emp.work_mode == "WFH")

        # Look for an approved shift request (Shift or WFH) covering today
        # Latest request (by created_at) takes precedence
        approved_request = ShiftRequest.query.filter(
            ShiftRequest.employee_id == emp.employee_id,
            ShiftRequest.status == "Approved",
            ShiftRequest.request_type.in_(["Shift", "WFH", "Office"]),
            ShiftRequest.from_date <= today,
            ShiftRequest.to_date >= today
        ).order_by(ShiftRequest.created_at.desc()).first()

        if approved_request:
            effective_shift = approved_request.requested_shift or permanent_shift
            if approved_request.requested_work_mode:
                is_wfh = (approved_request.requested_work_mode == "WFH")
            elif (approved_request.request_type or "").strip().upper() == "WFH":
                is_wfh = True
            else:
                is_wfh = is_permanent_wfh
            is_shift_changed = True
        else:
            effective_shift = permanent_shift
            is_wfh = is_permanent_wfh
            is_shift_changed = False

        effective_work_mode = "WFH" if is_wfh else "Office"

        return jsonify({
            "effective_shift": effective_shift,
            "permanent_shift": permanent_shift,
            "is_wfh": is_wfh,
            "is_permanent_wfh": is_permanent_wfh,
            "is_shift_changed": is_shift_changed,
            "effective_work_mode": effective_work_mode,
            "permanent_work_mode": emp.work_mode or "Office"
        })
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ==========================================
# MANAGER DIRECT SUBMIT & AUTO-APPROVE (Retrospective/Direct Request)
# ==========================================
@shift_bp.route("/manager-submit", methods=["POST"])
def manager_submit_shift():
    """
    Manager directly applies and auto-approves a Shift, WFH, or Office mode request
    on behalf of an employee (supports backdated dates for missed entries).
    """
    try:
        data = request.get_json() or {}
        employee_id = data.get("employee_id")
        from_date_str = data.get("from_date")
        to_date_str = data.get("to_date")
        requested_shift = data.get("requested_shift")
        requested_work_mode = data.get("requested_work_mode") or "WFH"
        request_type = data.get("request_type") or "WFH"
        reason = (data.get("reason") or "Direct manager entry").strip()
        manager_name = (data.get("manager_name") or "Manager").strip()

        if not employee_id or not from_date_str or not to_date_str:
            return jsonify({"success": False, "message": "employee_id, from_date, and to_date are required."}), 400

        emp_code = str(employee_id).strip()
        employee = Employee.query.filter(Employee.employee_id == emp_code).first()
        if not employee:
            try:
                employee = Employee.query.get(int(emp_code))
            except (ValueError, TypeError):
                pass

        if not employee:
            return jsonify({"success": False, "message": "Employee not found."}), 404

        from_date = datetime.strptime(from_date_str, "%Y-%m-%d").date()
        to_date = datetime.strptime(to_date_str, "%Y-%m-%d").date()

        # Check for existing approved Shift/WFH/Office request in the date range
        if request_type == "Shift":
            category_filter = ShiftRequest.request_type == "Shift"
        else:
            category_filter = ShiftRequest.request_type.in_(["WFH", "Office"])

        existing_approved_request = ShiftRequest.query.filter(
            ShiftRequest.employee_id == employee.employee_id,
            ShiftRequest.status == "Approved",
            category_filter,
            ShiftRequest.from_date <= to_date,
            ShiftRequest.to_date >= from_date
        ).first()

        if existing_approved_request:
            req_label = existing_approved_request.request_type or "Shift/WFH"
            return jsonify({
                "success": False,
                "message": f"An approved {req_label} request already exists from {existing_approved_request.from_date} to {existing_approved_request.to_date}. Please cancel the active approved request first before applying for a new {req_label.lower()}."
            }), 400

        current_shift = (employee.shift_timing or "General Shift").strip()
        current_work_mode = employee.work_mode or "Office"

        # Create auto-approved ShiftRequest record
        now = datetime.utcnow()
        shift_request = ShiftRequest(
            employee_id=employee.employee_id,
            employee_name=f"{employee.first_name} {employee.last_name}".strip(),
            current_shift=current_shift,
            requested_shift=requested_shift or current_shift,
            current_work_mode=current_work_mode,
            requested_work_mode=requested_work_mode,
            reason=f"[Manager Logged] {reason}",
            reporting_manager=employee.reporting_manager or manager_name,
            status="Approved",
            request_type=request_type,
            approved_by=manager_name,
            approved_at=now,
            from_date=from_date,
            to_date=to_date,
            shift_date=from_date,
            manager_comment=f"Directly created and approved by manager ({manager_name})"
        )
        db.session.add(shift_request)

        # Update Attendance records for the specified date range if attendance rows exist
        curr_date = from_date
        while curr_date <= to_date:
            attendance = Attendance.query.filter_by(
                user_id=employee.user_id,
                attendance_date=curr_date
            ).first()

            if attendance:
                if requested_shift:
                    attendance.shift_timing = requested_shift
                if requested_work_mode:
                    attendance.work_mode = requested_work_mode
                    if requested_work_mode == "WFH" and attendance.status == "Absent":
                        attendance.status = "Present"
            curr_date += timedelta(days=1)

        db.session.commit()

        # Emit socket notification
        try:
            from extensions import socketio
            socketio.emit("attendance_update", {"user_id": employee.user_id, "manager_status": "Approved"})
        except Exception as socket_err:
            print("Failed to emit manager-submit socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": f"Successfully logged and approved {request_type} request for {employee.first_name} {employee.last_name}."
        })

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "message": str(e)}), 500


@shift_bp.route("/<int:request_id>/document", methods=["GET"])
def download_supportive_document(request_id):
    try:
        from utils.compat import send_file
        import os
        req = ShiftRequest.query.get(request_id)
        if not req or not req.supportive_document:
            return jsonify({"error": "Document not found"}), 404

        full_path = get_upload_path(req.supportive_document)
        if os.path.exists(full_path):
            filename = os.path.basename(full_path)
            return send_file(
                full_path,
                as_attachment=True,
                download_name=filename
            )
        else:
            return jsonify({"error": "File not found on disk"}), 404
    except Exception as e:
        return jsonify({"error": str(e)}), 500