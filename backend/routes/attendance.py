from utils.compat import Blueprint, request, jsonify, get_client_ip
from utils.jwt_helper import jwt_required, get_jwt_identity
from utils.employee_cache import get_all_employees_cached
from models.database import db
from models.attendance import Attendance
from datetime import datetime
from models.employee import Employee
from models.user import User
from datetime import date
from sqlalchemy import extract, or_, func
from sqlalchemy import extract
from sqlalchemy.orm.attributes import flag_modified
from datetime import timedelta
from openpyxl.styles import Font
from openpyxl.styles import PatternFill
from utils.compat import send_file
from zoneinfo import ZoneInfo
from models.leave import LeaveRequest, LeaveLedger
from models.payment_details import PaymentDetails
from io import BytesIO
import os
import pymysql
from middleware.auth import auth_required
from utils.jwt_helper import get_jwt_identity



from openpyxl import Workbook
from openpyxl.styles import (
    Font,
    PatternFill,
    Border,
    Side,
    Alignment
)
from openpyxl.utils import get_column_letter


attendance_bp = Blueprint(
    "attendance",
    __name__
)

# ---------------------------------------------------------------------------
# Redis cache for GET /api/attendance/ (daily attendance list).
# Uses a version key so ANY commit touching Attendance, LeaveRequest, or
# ShiftRequest invalidates all cached dates in O(1).
# ---------------------------------------------------------------------------
from sqlalchemy import event as _sa_event, and_
from models.shift_request import ShiftRequest
from utils.redis_client import get_redis as _get_redis, cache_get_json, cache_set_json

ATTENDANCE_VER_KEY = "peoplehub:api:attendance:ver"
ATTENDANCE_CACHE_PREFIX = "peoplehub:api:attendance:daily:v2"
ATTENDANCE_CACHE_TTL = 15  # seconds (keeps live elapsed gross_hours fresh)


def _get_attendance_cache_ver():
    r = _get_redis()
    if r is None:
        return "1"
    try:
        return r.get(ATTENDANCE_VER_KEY) or "1"
    except Exception:
        return "1"


def invalidate_attendance_cache():
    r = _get_redis()
    if r is None:
        return
    try:
        r.incr(ATTENDANCE_VER_KEY)
    except Exception:
        pass


def _mark_attendance_changes(session, flush_context):
    for obj in list(session.new) + list(session.dirty) + list(session.deleted):
        if isinstance(obj, (Attendance, LeaveRequest, ShiftRequest)):
            session.info["attendance_changed"] = True
            return


def _invalidate_attendance_after_commit(session):
    if session.info.pop("attendance_changed", False):
        invalidate_attendance_cache()


def _clear_attendance_flag_after_rollback(session):
    session.info.pop("attendance_changed", None)


_att_session_factory = db.session.session_factory
if not _sa_event.contains(_att_session_factory, "after_flush", _mark_attendance_changes):
    _sa_event.listen(_att_session_factory, "after_flush", _mark_attendance_changes)
    _sa_event.listen(_att_session_factory, "after_commit", _invalidate_attendance_after_commit)
    _sa_event.listen(_att_session_factory, "after_rollback", _clear_attendance_flag_after_rollback)


def get_ist_now():
    return datetime.now(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)


def get_ist_today():
    return datetime.now(ZoneInfo("Asia/Kolkata")).date()


@attendance_bp.route("/debug-attendance", methods=["GET"])
def debug_attendance():
    try:
        from models.attendance import Attendance
        from models.employee import Employee
        import datetime
        emp = Employee.query.filter(Employee.first_name.like("%Sangeetha%")).first()
        if emp:
            start_date = datetime.date(2026, 7, 25)
            end_date = datetime.date(2026, 8, 24)
            records = Attendance.query.filter(
                Attendance.user_id == emp.user_id,
                Attendance.attendance_date >= start_date,
                Attendance.attendance_date <= end_date
            ).all()
            details = []
            for r in records:
                details.append({
                    "date": str(r.attendance_date),
                    "type": str(type(r.attendance_date)),
                    "status": r.status
                })
            return jsonify({
                "success": True,
                "employee": f"{emp.first_name} {emp.last_name}",
                "user_id": emp.user_id,
                "employee_id": emp.employee_id,
                "records": details
            })
        return jsonify({"success": False, "error": "Employee not found"})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)})


def is_office_network(ip_address: str) -> bool:
    import os
    if not ip_address:
        return False
    prefixes = os.environ.get("OFFICE_IP_PREFIXES", "10.,172.18.,127.0.0.1,::1").split(",")
    return any(ip_address.startswith(prefix.strip()) for prefix in prefixes if prefix.strip())


def get_effective_work_mode(employee, today_date=None) -> str:
    """
    Returns the employee's effective work mode for today:
    If employee's profile is Office, but the manager has approved a WFH request
    for today (or requested_work_mode is WFH), this returns 'WFH' so they are
    allowed to check in, start/stop lunch, start/stop tea break, pause timesheet,
    and check out from their home network without office network restrictions.
    For employees whose base profile is Flexible, PM, or Hybrid, they are inherently
    allowed remote network access, so checking in at the office does not strip their
    remote check-out or break privileges.
    """
    if not employee:
        return "Office"
    from models.shift_request import ShiftRequest
    if today_date is None:
        today_date = get_ist_today()
    emp_ids = []
    if employee.employee_id:
        emp_ids.append(employee.employee_id)
    if employee.id:
        emp_ids.append(employee.id)

    approved_request = ShiftRequest.query.filter(
        ShiftRequest.employee_id.in_(emp_ids),
        ShiftRequest.status == "Approved",
        ShiftRequest.from_date <= today_date,
        ShiftRequest.to_date >= today_date
    ).order_by(ShiftRequest.created_at.desc()).first()

    effective_work_mode = (employee.work_mode or "Office").strip()
    emp_base_mode = (employee.work_mode or "").strip().lower()
    is_flexible_profile = emp_base_mode in ("flexible", "pm", "hybrid")

    if approved_request:
        req_mode = (approved_request.requested_work_mode or "").strip()
        req_type = (approved_request.request_type or "").strip().upper()

        if req_mode.upper() == "WFH" or req_type == "WFH":
            effective_work_mode = "WFH"
        elif req_mode.lower() == "office" or req_type == "OFFICE":
            # For inherently flexible/PM/hybrid employees, office-tagged attendance
            # documents office presence but does not lock them to the office LAN.
            if is_flexible_profile:
                effective_work_mode = employee.work_mode.strip()
            else:
                effective_work_mode = "Office"
        elif req_mode:
            effective_work_mode = req_mode
    return effective_work_mode



@attendance_bp.route("/checkin", methods=["POST"])
@jwt_required()
def check_in():

    try:

        data = request.json

        user_id = data.get("user_id")

        if not user_id:
            return jsonify({
                "success": False,
                "message": "User ID is required"
            }), 400

        if str(get_jwt_identity()) != str(user_id):
            return jsonify({
                "success": False,
                "message": "Unauthorized"
            }), 403

        employee = Employee.query.filter_by(
            user_id=user_id
        ).first()

        if not employee:
            return jsonify({
                "success": False,
                "message": "Employee not found"
            }), 404

        payload_ip = (data.get("client_ip") or "").strip()
        client_ip = payload_ip if payload_ip else get_client_ip()

        # =====================================
        # SHIFT & WORK MODE VALIDATION
        # =====================================
        from models.shift_request import ShiftRequest
        from sqlalchemy import or_
        today_date = get_ist_today()

        # Check if there is an approved shift or WFH request for today
        emp_ids = []
        if employee.employee_id:
            emp_ids.append(employee.employee_id)
        if employee.id:
            emp_ids.append(employee.id)

        approved_request = ShiftRequest.query.filter(
            ShiftRequest.employee_id.in_(emp_ids),
            ShiftRequest.status == "Approved",
            ShiftRequest.from_date <= today_date,
            ShiftRequest.to_date >= today_date
        ).order_by(ShiftRequest.created_at.desc()).first()

        # Determine effective work mode for today:
        # If manager approved a WFH request, allow check-in from home!
        effective_work_mode = (employee.work_mode or "Office").strip()
        if approved_request:
            if approved_request.requested_work_mode:
                effective_work_mode = approved_request.requested_work_mode.strip()
            elif (approved_request.request_type or "").strip().upper() == "WFH":
                effective_work_mode = "WFH"
            elif (approved_request.request_type or "").strip().upper() == "OFFICE":
                effective_work_mode = "Office"

        emp_base_mode = (employee.work_mode or "").strip().lower() if employee else ""
        is_flexible_employee = emp_base_mode in ("flexible", "pm", "hybrid")

        if effective_work_mode.lower() == "office" and not is_flexible_employee:
            if not is_office_network(client_ip):
                return jsonify({
                    "success": False,
                    "message": "Check-in is only allowed from the office network for employees in Office mode."
                }), 400

        if approved_request and approved_request.requested_shift:
            shift_name = (approved_request.requested_shift or "").strip().lower()
        else:
            shift_name = (
                employee.shift_timing or ""
            ).strip().lower()

        # Use IST time for shift validation (not server UTC)
        current_time = datetime.now(ZoneInfo("Asia/Kolkata")).time()

        # First Shift (07:00 AM - 04:00 PM)
        if shift_name == "first shift":

            allowed_time = datetime.strptime(
                "07:00",
                "%H:%M"
            ).time()

            # if current_time < allowed_time:
            #     return jsonify({
            #         "success": False,
            #         "message":
            #         "First Shift check-in allowed only after 07:00 AM"
            #     }), 400

        # General Shift (09:00 AM - 06:00 PM)
        elif shift_name == "general shift":

            allowed_time = datetime.strptime(
                "09:00",
                "%H:%M"
            ).time()

            # if current_time < allowed_time:

            #     return jsonify({
            #         "success": False,
            #         "message":
            #         "General Shift check-in allowed only after 09:00 AM"
            #     }), 400

        # Second Shift (12:00 PM - 09:00 PM)
        elif shift_name == "second shift":

            allowed_time = datetime.strptime(
                "12:00",
                "%H:%M"
            ).time()

            # if current_time < allowed_time:

            #     return jsonify({
            #         "success": False,
            #         "message":
            #         "Second Shift check-in allowed only after 12:00 PM"
            #     }), 400

        # Night Shift (10:00 PM - 06:00 AM)
        elif shift_name == "night shift":

            allowed_time = datetime.strptime(
                "22:00",
                "%H:%M"
            ).time()

            # if current_time < allowed_time:
            #     return jsonify({
            #         "success": False,
            #         "message":
            #         "You have a night shift"
            #     }), 400

        # =====================================
        # APPROVED LEAVE CHECK — block check-in on approved leave days
        # =====================================
        from models.leave import LeaveRequest
        from sqlalchemy import or_ as sql_or

        approved_leave_today = LeaveRequest.query.filter(
            LeaveRequest.employee_id == employee.employee_id,
            LeaveRequest.status == "Approved",
            LeaveRequest.request_type == "Leave",
            LeaveRequest.from_date <= today_date,
            LeaveRequest.to_date >= today_date
        ).first()

        if approved_leave_today and (approved_leave_today.total_days is None or approved_leave_today.total_days > 0.5):
            leave_type = approved_leave_today.leave_type or "Leave"
            return jsonify({
                "success": False,
                "message": f"You are on approved {leave_type} today. Check-in is not allowed on leave days.",
                "on_leave": True
            }), 403

        # =====================================
        # CHECK ALREADY CHECKED IN
        # =====================================

        today = get_ist_today()

        attendance = Attendance.query.filter_by(
            user_id=user_id,
            attendance_date=today
        ).first()

        if attendance and attendance.check_in:
            if not attendance.check_out:
                return jsonify({
                    "success": False,
                    "message": "You are already checked in."
                }), 400

            return jsonify({
                "success": False,
                "message": "You have already checked out for today. You cannot check in again."
            }), 400
        elif attendance:
            # =====================================
            # UPDATE EXISTING PLACEHOLDER ROW
            # =====================================
            attendance.check_in = get_ist_now()
            attendance.check_in_ip = client_ip
            attendance.status = "Check In"
            if approved_request and approved_request.requested_shift:
                attendance.shift_timing = approved_request.requested_shift
        else:
            # =====================================
            # CREATE ATTENDANCE
            # =====================================
            effective_shift = approved_request.requested_shift if (approved_request and approved_request.requested_shift) else (employee.shift_timing or "General Shift")
            attendance = Attendance(
                user_id=user_id,
                attendance_date=today,
                check_in=get_ist_now(),
                check_in_ip=client_ip,
                status="Check In",
                shift_timing=effective_shift
            )

        db.session.add(attendance)

        # Update and resolve related notifications
        try:
            from models.notification import Notification
            from extensions import socketio

            # 1. Look up manager's employee details to locate their socket room
            from routes.employees import is_manager_match
            manager_name = employee.reporting_manager or ""
            manager_emp = None
            for e in [e for e in get_all_employees_cached() if (e.status or "").lower() != "inactive"]:
                full_name = f"{e.first_name or ''} {e.last_name or ''}".strip()
                if is_manager_match(manager_name, full_name):
                    manager_emp = e
                    break

            # 3. Mark the reminder notification for employee as completed/resolved
            reminder_notifs = Notification.query.filter(
                Notification.title == "🔔 Check-In Reminder",
                Notification.related_id == employee.id,
                Notification.resolved == False
            ).all()

            for r in reminder_notifs:
                r.resolved = True
                r.status = "Completed"
                r.resolved_at = datetime.utcnow()
                socketio.emit(
                    "manager_notification_resolved",
                    {"notification_id": r.id, "status": "Completed"},
                    to=str(employee.id)
                )


        except Exception as delete_err:
            print("Failed to process check-in notifications update:", str(delete_err))

        db.session.commit()

        # Emit attendance_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            from datetime import timedelta
            
            # Calculate virtual check_in time for frontend timer to ignore gaps
            if attendance.check_in:
                virtual_check_in = attendance.check_in + timedelta(minutes=(attendance.total_gap_minutes or 0))
                check_in_str = virtual_check_in.strftime("%I:%M %p")
            else:
                check_in_str = None
                
            payload = {
                "id": employee.id,
                "user_id": employee.user_id,
                "attendance_status": "Present",
                "check_in": check_in_str,
                "check_out": None,
                "working_hours": 0.0,
                "lunch_minutes": attendance.lunch_minutes or 0,
                "tea_minutes": attendance.tea_minutes or 0,
                "shift": (approved_request.requested_shift if (approved_request and approved_request.requested_shift) else (attendance.shift_timing or employee.shift_timing or "General Shift")),
                "manager_status": attendance.manager_status or "Pending",
                "work_mode": effective_work_mode,
                "checked_in": True,
                "lunch_break": False,
                "tea_break": False,
                "is_paused": False,
                "paused_start": None,
                "paused_minutes": 0
            }
            socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit check-in socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message":
            "Checked In Successfully"
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@attendance_bp.route("/checkout", methods=["POST"])
@jwt_required()
def check_out():

    try:

        data = request.json

        user_id = data.get("user_id")

        if not user_id:
            return jsonify({
                "success": False,
                "error": "User ID is required"
            }), 400

        if str(get_jwt_identity()) != str(user_id):
            return jsonify({
                "success": False,
                "error": "Unauthorized"
            }), 403

        print("CHECKOUT USER ID:", user_id)

        attendance = Attendance.query.filter(
            Attendance.user_id == user_id,
            Attendance.check_in.isnot(None),
            Attendance.check_out.is_(None)
        ).order_by(
            Attendance.id.desc()
        ).first()

        print("ATTENDANCE FOUND:", attendance)

        if not attendance:
            return jsonify({
                "success": False,
                "error": "No active check-in found"
            }), 404

        if not attendance.check_in:
            return jsonify({
                "success": False,
                "error": "Check-in time missing"
            }), 400

        attendance.check_out = get_ist_now()

        employee = Employee.query.filter_by(user_id=user_id).first()
        payload_ip = (data.get("client_ip") or "").strip()
        checkout_ip = payload_ip if payload_ip else get_client_ip()

        # Use the attendance record's original date if available (handles post-midnight checkouts)
        att_date = attendance.attendance_date if attendance and attendance.attendance_date else get_ist_today()
        effective_work_mode = get_effective_work_mode(employee, att_date) if employee else "Office"
        emp_base_mode = (employee.work_mode or "").strip().lower() if employee else ""
        is_flexible_employee = emp_base_mode in ("flexible", "pm", "hybrid")

        if effective_work_mode.lower() == "office" and not is_flexible_employee:
            if not is_office_network(checkout_ip):
                return jsonify({
                    "success": False,
                    "error": "Check-out is only allowed from the office network for employees in Office mode."
                }), 400

        attendance.check_out_ip = checkout_ip

        # IP Mismatch check (Option B) - Only enforced for strict Office mode employees (ignore WFH, Flexible & Hybrid)
        is_office_mode = (effective_work_mode.lower() == "office") and not is_flexible_employee

        check_in_ip = attendance.check_in_ip
        if is_office_mode and check_in_ip and check_in_ip != checkout_ip:
            attendance.manager_status = "Need Clarification"
            history = list(attendance.clarification_history or [])
            msg_entry = {
                "sender_id": "system",
                "sender_name": "System",
                "sender_role": "system",
                "comment": f"IP address mismatch detected (Checked in from {check_in_ip}, Checked out from {checkout_ip}).",
                "timestamp": get_ist_now().isoformat()
            }
            history.append(msg_entry)
            attendance.clarification_history = history
            flag_modified(attendance, "clarification_history")

        if attendance.is_paused:
            attendance.is_paused = False
            paused_end = get_ist_now()
            if attendance.paused_start:
                added_mins = int((paused_end - attendance.paused_start).total_seconds() / 60)
                attendance.paused_minutes = (attendance.paused_minutes or 0) + added_mins
                attendance.paused_start = None

        total_seconds = (
            attendance.check_out -
            attendance.check_in
        ).total_seconds()

        break_minutes = (
            attendance.total_break_minutes or 0
        )
        
        gap_minutes = (
            attendance.total_gap_minutes or 0
        )

        paused_minutes = (
            attendance.paused_minutes or 0
        )

        total_seconds -= break_minutes * 60
        total_seconds -= gap_minutes * 60
        total_seconds -= paused_minutes * 60

        hours_decimal = total_seconds / 3600
        attendance.total_hours = int(hours_decimal * 100) / 100

        calculate_attendance_status(attendance)

        db.session.commit()

        # Emit attendance_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            if employee:
                payload = {
                    "id": employee.id,
                    "user_id": employee.user_id,
                    "attendance_status": "Checked Out",
                    "check_in": attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None,
                    "check_out": attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None,
                    "working_hours": attendance.total_hours or 0.0,
                    "lunch_minutes": attendance.lunch_minutes or 0,
                    "tea_minutes": attendance.tea_minutes or 0,
                    "shift": employee.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Pending",
                    "checked_in": False,
                    "lunch_break": False,
                    "tea_break": False,
                    "is_paused": False,
                    "paused_start": None,
                    "paused_minutes": attendance.paused_minutes or 0
                }
                socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit checkout socket:", str(socket_err))

        is_mismatch = is_office_mode and bool(check_in_ip and check_in_ip != checkout_ip)
        message = "Checked Out Successfully (IP mismatch detected, clarification required)" if is_mismatch else "Checked Out Successfully"
        return jsonify({
            "success": True,
            "message": message,
            "check_in": attendance.check_in.strftime("%Y-%m-%d %H:%M:%S"),
            "check_out": attendance.check_out.strftime("%Y-%m-%d %H:%M:%S"),
            "total_hours": attendance.total_hours,
            "ip_mismatch": bool(is_mismatch)
        }), 200

    except Exception as e:

        db.session.rollback()

        print("CHECKOUT ERROR:", str(e))

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500

def calculate_attendance_status(attendance):
    """
    Calculate and update the attendance status (Present, Half Day, Absent)
    based on the gross duration from check-in to check-out (including breaks).
    - < 4 hours: Absent
    - < 7 hours: Half Day
    - >= 7 hours: Present
    """
    # 1. Determine effective check-in and check-out (Web Entry ONLY)
    eff_in = attendance.check_in
    eff_out = attendance.check_out

    if eff_in and eff_out:
        # Status calculation: gross time minus paused and gap minutes (breaks are INCLUDED)
        gross_seconds = (eff_out - eff_in).total_seconds()
        gap_mins = getattr(attendance, 'total_gap_minutes', 0) or 0
        paused_mins = getattr(attendance, 'paused_minutes', 0) or 0
        status_seconds = gross_seconds - (gap_mins + paused_mins) * 60
        status_calc_hours = max(status_seconds, 0) / 3600.0
    elif eff_in:
        # If currently checked in, calculate elapsed gross hours till now (if today)
        now = get_ist_now()
        if attendance.attendance_date == now.date():
            gross_seconds = (now - eff_in).total_seconds()
            gap_mins = getattr(attendance, 'total_gap_minutes', 0) or 0
            paused_mins = getattr(attendance, 'paused_minutes', 0) or 0
            status_seconds = gross_seconds - (gap_mins + paused_mins) * 60
            status_calc_hours = max(status_seconds, 0) / 3600.0
        else:
            # Past date without check-out
            status_calc_hours = 0.0
    else:
        status_calc_hours = 0.0

    # 1.5 Add Approved Permission Hours
    att_user_id = getattr(attendance, 'user_id', None)
    att_emp_id = getattr(attendance, 'employee_id', None)
    emp_code_str = ""
    if (att_user_id or att_emp_id) and attendance.attendance_date:
        try:
            from models.employee import Employee
            from models.leave import LeaveRequest
            from sqlalchemy import or_ as sql_or

            total_perm_hours = 0.0
            emp = None
            if att_user_id:
                emp = Employee.query.filter_by(user_id=att_user_id).first()
            if not emp and att_emp_id:
                emp = Employee.query.filter_by(id=att_emp_id).first() or Employee.query.filter_by(employee_id=str(att_emp_id)).first()
            emp_code_str = str(emp.employee_id) if emp and emp.employee_id else ""
            if emp_code_str:
                permissions = LeaveRequest.query.filter(
                    LeaveRequest.request_type == "Permission",
                    LeaveRequest.status == "Approved",
                    LeaveRequest.permission_date == attendance.attendance_date,
                    LeaveRequest.employee_id == str(emp_code_str)
                ).all()
                for permission in permissions:
                    if permission.from_time and permission.to_time:
                        f_time = permission.from_time
                        t_time = permission.to_time
                        f_sec = f_time.hour * 3600 + f_time.minute * 60 + getattr(f_time, 'second', 0)
                        t_sec = t_time.hour * 3600 + t_time.minute * 60 + getattr(t_time, 'second', 0)
                        permission_hours = max(t_sec - f_sec, 0) / 3600.0
                        total_perm_hours += permission_hours
                        status_calc_hours += permission_hours
        except Exception as e:
            print("Error calculating permission hours in attendance status:", e)

    # 1.6 Add Manager Adjustment Minutes (added_minutes)
    added_mins = getattr(attendance, 'added_minutes', 0) or 0
    if added_mins > 0:
        status_calc_hours += (added_mins / 60.0)

    # 2. Determine status
    if eff_in and not eff_out:
        # Checked in but not yet checked out
        now = get_ist_now()
        if attendance.attendance_date == now.date():
            # Still live session today — mark as Check In
            attendance.status = "Check In"
            return
        # Past date without checkout — treat as Absent
        attendance.status = "Absent"
        return

    # Check for approved leaves on this attendance date
    if (att_user_id or att_emp_id) and attendance.attendance_date:
        try:
            from models.leave import LeaveRequest

            leave_filters = [
                LeaveRequest.request_type == "Leave",
                LeaveRequest.status == "Approved",
                LeaveRequest.from_date <= attendance.attendance_date,
                LeaveRequest.to_date >= attendance.attendance_date
            ]
            if emp_code_str:
                leave_filters.append(LeaveRequest.employee_id == emp_code_str)

            day_approved_leaves = LeaveRequest.query.filter(*leave_filters).all()
            if day_approved_leaves:
                total_leave_days = sum(l.total_days or 0.0 for l in day_approved_leaves)
                if total_leave_days >= 1.0:
                    # Full day covered by approved leave(s) (e.g. 1 full day OR First Half + Second Half)
                    attendance.status = "Leave"
                    attendance.leave_type = day_approved_leaves[0].leave_type
                    return
                elif total_leave_days > 0.0:
                    # Single half day leave
                    attendance.status = "Half Day"
                    attendance.leave_type = day_approved_leaves[0].leave_type
                    return
        except Exception as e:
            print("Error checking approved leaves in calculate_attendance_status:", e)

    if status_calc_hours < 4.0:
        attendance.status = "Absent"
    else:
        is_weekend = attendance.attendance_date.weekday() >= 5
        is_holiday = False
        try:
            from models.holiday import Holiday, HolidayOverride
            override = HolidayOverride.query.filter_by(date=attendance.attendance_date).first()
            if override:
                if override.override_type == "Holiday":
                    is_holiday = True
            else:
                if Holiday.query.filter_by(date=attendance.attendance_date).first():
                    is_holiday = True
        except Exception:
            pass

        is_weekoff = is_date_week_off(attendance.attendance_date)
        if is_holiday or is_weekoff:
            req_hours = 7.0
        elif attendance.attendance_date.weekday() == 5:
            req_hours = 8.0
        else:
            req_hours = 9.0
        
        if status_calc_hours < req_hours:
            # Check for weekly 15-minute grace period
            if (req_hours - status_calc_hours) <= (15.0 / 60.0) and hasattr(attendance, 'used_weekly_grace'):
                from models.attendance import Attendance
                from sqlalchemy import cast, Date
                from datetime import timedelta
                
                att_date = attendance.attendance_date
                start_of_week = att_date - timedelta(days=att_date.weekday())
                end_of_week = start_of_week + timedelta(days=6)
                
                used_grace_record = Attendance.query.filter(
                    Attendance.user_id == attendance.user_id,
                    cast(Attendance.attendance_date, Date) >= start_of_week,
                    cast(Attendance.attendance_date, Date) <= end_of_week,
                    Attendance.used_weekly_grace == True,
                    Attendance.id != attendance.id
                ).first()
                
                if not used_grace_record:
                    attendance.used_weekly_grace = True
                    attendance.status = "Present"
                else:
                    attendance.used_weekly_grace = False
                    attendance.status = "Half Day"
            else:
                if hasattr(attendance, 'used_weekly_grace'):
                    attendance.used_weekly_grace = False
                attendance.status = "Half Day"
        else:
            if hasattr(attendance, 'used_weekly_grace'):
                attendance.used_weekly_grace = False
            attendance.status = "Present"

    # 3. PM Mode Biometric Priority Rule:
    # In PM WFO mode, biometric is strictly preferred.
    # If card check-in exists, base status primarily on effective biometric hours (card hours + approved permissions).
    try:
        emp_work_mode = (emp.work_mode or "Office").strip().upper() if emp and hasattr(emp, 'work_mode') else "OFFICE"
        rec_work_mode = (getattr(attendance, 'work_mode', None) or "").strip().upper()
        is_pm_emp = (emp_work_mode == "PM") or (rec_work_mode == "PM")
        is_pm_wfh = is_pm_emp and (rec_work_mode == "WFH")

        if is_pm_emp and not is_pm_wfh and attendance.status in ("Present", "Half Day"):
            card_hrs_val = attendance.card_working_hours or 0.0
            perm_hrs_val = locals().get('total_perm_hours', 0.0)
            if attendance.card_check_in or card_hrs_val > 0:
                effective_card_hours = card_hrs_val + perm_hrs_val
                if effective_card_hours < 6.0:
                    attendance.status = "Half Day"
                else:
                    attendance.status = "Present"
    except Exception as e:
        print("Error evaluating PM mode biometric status in calculate_attendance_status:", e)


def sync_biometric_to_web_entry(attendance):
    """
    Do NOT copy biometric card punch times to web punch times.
    Biometric card entry punch times are kept strictly separate under card_check_in and card_check_out.
    """
    return False


@attendance_bp.route("/sync-logs", methods=["POST"])
def sync_card_logs():
    try:
        data = request.json
        logs = data.get("logs", [])
        
        if not logs:
            return jsonify({
                "success": True,
                "message": "No logs provided"
            }), 200

        print(f"Syncing {len(logs)} card logs...")
        processed_count = 0
        batch_attendance = {}

        for log in logs:
            emp_code = str(log.get("employee_code", "")).strip()
            log_time_str = log.get("log_time")
            direction = str(log.get("direction", "")).strip().lower()

            if not emp_code or not log_time_str:
                continue

            # Parse log time
            try:
                # Support various formats, standard is %Y-%m-%d %H:%M:%S
                if "T" in log_time_str:
                    log_dt = datetime.fromisoformat(log_time_str.replace("Z", ""))
                else:
                    log_dt = datetime.strptime(log_time_str, "%Y-%m-%d %H:%M:%S")
            except Exception as pe:
                print(f"Failed to parse log time '{log_time_str}': {pe}")
                continue

            # Find employee by employee_id (Postgres)
            employee = Employee.query.filter_by(employee_id=emp_code).first()
            if not employee:
                print(f"Sync skip: Employee code '{emp_code}' not found in Peoplehub database")
                continue

            att_date = log_dt.date()
            cache_key = (employee.user_id, att_date)

            # Find or create Attendance for that employee and date
            if cache_key in batch_attendance:
                attendance = batch_attendance[cache_key]
            else:
                attendance = Attendance.query.filter_by(
                    user_id=employee.user_id,
                    attendance_date=att_date
                ).first()

                if not attendance:
                    attendance = Attendance(
                        user_id=employee.user_id,
                        attendance_date=att_date,
                        status="Present",
                        shift_timing=employee.shift_timing or "General Shift"
                    )
                    db.session.add(attendance)
                batch_attendance[cache_key] = attendance

            # Update Card Punch times
            if direction == "in":
                if not attendance.card_check_in:
                    attendance.card_check_in = log_dt
                else:
                    # Keep earliest punch for check-in
                    attendance.card_check_in = min(attendance.card_check_in, log_dt)
            elif direction == "out":
                if not attendance.card_check_out:
                    attendance.card_check_out = log_dt
                else:
                    # Keep latest punch for check-out
                    attendance.card_check_out = max(attendance.card_check_out, log_dt)
            else:
                # If direction is not specified, auto-determine based on order of punches
                if not attendance.card_check_in:
                    attendance.card_check_in = log_dt
                else:
                    # Compare and set as check-in or check-out
                    if log_dt < attendance.card_check_in:
                        attendance.card_check_out = attendance.card_check_in
                        attendance.card_check_in = log_dt
                    else:
                        if not attendance.card_check_out:
                            attendance.card_check_out = log_dt
                        else:
                            attendance.card_check_out = max(attendance.card_check_out, log_dt)

            # Calculate card working hours
            if attendance.card_check_in and attendance.card_check_out:
                total_seconds = (attendance.card_check_out - attendance.card_check_in).total_seconds()
                hours_decimal = max(total_seconds, 0) / 3600
                attendance.card_working_hours = int(hours_decimal * 100) / 100
            else:
                attendance.card_working_hours = 0.0

            # Sync to web check_in / check_out columns if they are NULL
            sync_biometric_to_web_entry(attendance)

            # Recalculate status
            calculate_attendance_status(attendance)

            processed_count += 1

            # Emit dashboard update
            try:
                from extensions import socketio
                
                web_in_str = attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None
                web_out_str = attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None
                card_in_str = attendance.card_check_in.strftime("%I:%M %p") if attendance.card_check_in else None
                card_out_str = attendance.card_check_out.strftime("%I:%M %p") if attendance.card_check_out else None

                payload = {
                    "id": employee.id,
                    "user_id": employee.user_id,
                    "attendance_status": attendance.status,
                    "used_weekly_grace": getattr(attendance, "used_weekly_grace", False),
                    "check_in": web_in_str,
                    "check_out": web_out_str,
                    "working_hours": attendance.total_hours or 0.0,
                    "card_check_in": card_in_str,
                    "card_check_out": card_out_str,
                    "card_working_hours": attendance.card_working_hours or 0.0,
                    "shift": employee.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Pending",
                    "checked_in": (attendance.check_in is not None and attendance.check_out is None),
                    "card_checked_in": (attendance.card_check_in is not None and attendance.card_check_out is None),
                }
                socketio.emit("attendance_update", payload)
            except Exception as se:
                print("Socket emit error during card sync:", se)

        db.session.commit()
        return jsonify({
            "success": True,
            "message": f"Successfully processed {processed_count} logs"
        }), 200

    except Exception as e:
        db.session.rollback()
        print("SYNC ERROR:", str(e))
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@attendance_bp.route("/status/<int:user_id>")
def attendance_status(user_id):

    attendance = Attendance.query.filter_by(
        user_id=user_id,
        attendance_date=get_ist_today()
    ).order_by(
        Attendance.id.desc()
    ).first()

    if not attendance:
        return jsonify({
            "checked_in": False,
            "checked_out": False
        })

    # User is checked in if they have check_in/card_check_in and haven't checked out on those channels
    web_active = (attendance.check_in is not None) and (attendance.check_out is None)
    card_active = (attendance.card_check_in is not None) and (attendance.card_check_out is None)
    is_checked_in = web_active or card_active

    has_checked_out = (attendance.check_in is not None and attendance.check_out is not None) or \
                      (attendance.card_check_in is not None and attendance.card_check_out is not None)

    effective_check_in = attendance.check_in or attendance.card_check_in

    return jsonify({
        "checked_in": is_checked_in,
        "checked_out": has_checked_out,
        "check_in": effective_check_in.isoformat() if effective_check_in else None,
        "check_out": (attendance.check_out or attendance.card_check_out).isoformat() if (attendance.check_out or attendance.card_check_out) else None,
        "lunch_break": attendance.lunch_break,
        "tea_break": attendance.tea_break,
        "lunch_start": attendance.lunch_start.isoformat() if attendance.lunch_start else None,
        "tea_start": attendance.tea_start.isoformat() if attendance.tea_start else None,
        "lunch_minutes": attendance.lunch_minutes or 0,
        "tea_minutes": attendance.tea_minutes or 0,
        "total_break_minutes": attendance.total_break_minutes or 0,
        "is_paused": attendance.is_paused or False,
        "paused_start": attendance.paused_start.isoformat() if attendance.paused_start else None,
        "paused_minutes": attendance.paused_minutes or 0,
        "working_hours": attendance.total_hours or 0.0
    })




@attendance_bp.route(
    "/lunch-break",
    methods=["POST", "PUT"]
)
@jwt_required()
def lunch_break():

    try:

        data = request.json

        if str(get_jwt_identity()) != str(data.get("user_id")):
            return jsonify({
                "success": False,
                "error": "Unauthorized"
            }), 403

        employee = Employee.query.filter_by(user_id=data.get("user_id")).first()
        if employee:
            effective_mode = get_effective_work_mode(employee, get_ist_today())
            emp_base_mode = (employee.work_mode or "").strip().lower()
            is_flexible_employee = emp_base_mode in ("flexible", "pm", "hybrid")
            if effective_mode.lower() == "office" and not is_flexible_employee:
                payload_ip = (data.get("client_ip") or "").strip()
                client_ip = payload_ip if payload_ip else get_client_ip()
                if not is_office_network(client_ip):
                    return jsonify({
                        "success": False,
                        "error": "Lunch break actions are only allowed from the office network for employees in Office mode."
                    }), 400

        attendance = Attendance.query.filter_by(
            user_id=data["user_id"],
            attendance_date=get_ist_today()
        ).order_by(
            Attendance.id.desc()
        ).first()

        if not attendance:
            return jsonify({
                "success": False,
                "error": "Attendance not found"
            }), 404

        # Verify they are currently checked in (web active or card active)
        web_active = (attendance.check_in is not None) and (attendance.check_out is None)
        card_active = (attendance.card_check_in is not None) and (attendance.card_check_out is None)
        if not (web_active or card_active):
            return jsonify({
                "success": False,
                "error": "User is not checked in or has already checked out."
            }), 400

        action = data.get("action")

        if action == "start":
            # Lunch is allowed only once per day — check existing lunch_minutes (no new column needed)
            if (attendance.lunch_minutes or 0) > 0 or attendance.lunch_break:
                return jsonify({
                    "success": False,
                    "error": "Lunch break is allowed only once per day."
                }), 400

            attendance.lunch_break = True
            attendance.lunch_start = get_ist_now()

        elif action == "stop":
            attendance.lunch_break = False
            attendance.lunch_end = get_ist_now()

            if attendance.lunch_start and attendance.lunch_end:
                added_mins = int((attendance.lunch_end - attendance.lunch_start).total_seconds() / 60)
                attendance.lunch_minutes = (attendance.lunch_minutes or 0) + added_mins
                attendance.lunch_start = None
                attendance.lunch_end = None

        attendance.total_break_minutes = (
            (attendance.lunch_minutes or 0) +
            (attendance.tea_minutes or 0)
        )

        db.session.commit()

        # Emit attendance_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            if employee:
                payload = {
                    "id": employee.id,
                    "user_id": employee.user_id,
                    "attendance_status": "Present" if not attendance.check_out else "Checked Out",
                    "check_in": attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None,
                    "check_out": attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None,
                    "working_hours": attendance.total_hours or 0.0,
                    "lunch_minutes": attendance.lunch_minutes or 0,
                    "tea_minutes": attendance.tea_minutes or 0,
                    "shift": employee.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Pending",
                    "checked_in": True if not attendance.check_out else False,
                    "lunch_break": attendance.lunch_break or False,
                    "tea_break": attendance.tea_break or False,
                    "lunch_start": attendance.lunch_start.isoformat() if attendance.lunch_start else None,
                    "lunch_end": attendance.lunch_end.isoformat() if attendance.lunch_end else None,
                    "is_paused": attendance.is_paused or False,
                    "paused_start": attendance.paused_start.isoformat() if attendance.paused_start else None,
                    "paused_minutes": attendance.paused_minutes or 0
                }
                socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit lunch socket:", str(socket_err))

        return jsonify({
            "success": True
        })

    except Exception as e:

        print("LUNCH BREAK ERROR:", str(e))

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500

@attendance_bp.route(
    "/tea-break",
    methods=["POST", "PUT"]
)
@jwt_required()
def tea_break():

    try:

        data = request.json

        if str(get_jwt_identity()) != str(data.get("user_id")):
            return jsonify({
                "success": False,
                "error": "Unauthorized"
            }), 403

        employee = Employee.query.filter_by(user_id=data.get("user_id")).first()
        if employee:
            effective_mode = get_effective_work_mode(employee, get_ist_today())
            emp_base_mode = (employee.work_mode or "").strip().lower()
            is_flexible_employee = emp_base_mode in ("flexible", "pm", "hybrid")
            if effective_mode.lower() == "office" and not is_flexible_employee:
                payload_ip = (data.get("client_ip") or "").strip()
                client_ip = payload_ip if payload_ip else get_client_ip()
                if not is_office_network(client_ip):
                    return jsonify({
                        "success": False,
                        "error": "Tea break actions are only allowed from the office network for employees in Office mode."
                    }), 400

        attendance = Attendance.query.filter_by(
            user_id=data["user_id"],
            attendance_date=get_ist_today()
        ).order_by(
            Attendance.id.desc()
        ).first()

        if not attendance:
            return jsonify({
                "success": False,
                "error": "Attendance not found"
            }), 404

        # Verify they are currently checked in (web active or card active)
        web_active = (attendance.check_in is not None) and (attendance.check_out is None)
        card_active = (attendance.card_check_in is not None) and (attendance.card_check_out is None)
        if not (web_active or card_active):
            return jsonify({
                "success": False,
                "error": "User is not checked in or has already checked out."
            }), 400

        action = data.get("action")

        if action == "start":
            # Tea is allowed twice per day — read count via raw SQL (column exists in DB, not in ORM model)
            from sqlalchemy import text as sql_text
            tea_count_row = db.session.execute(
                sql_text("SELECT tea_count FROM attendance WHERE id = :id"),
                {"id": attendance.id}
            ).fetchone()
            tea_count = (tea_count_row[0] or 0) if tea_count_row else 0

            if tea_count >= 2:
                return jsonify({
                    "success": False,
                    "error": "Tea break is allowed only twice per day."
                }), 400

            attendance.tea_break = True
            attendance.tea_start = get_ist_now()
            # Increment tea_count via raw SQL
            db.session.execute(
                sql_text("UPDATE attendance SET tea_count = :count WHERE id = :id"),
                {"count": tea_count + 1, "id": attendance.id}
            )

        elif action == "stop":
            attendance.tea_break = False
            attendance.tea_end = get_ist_now()

            if attendance.tea_start and attendance.tea_end:
                added_mins = int((attendance.tea_end - attendance.tea_start).total_seconds() / 60)
                attendance.tea_minutes = (attendance.tea_minutes or 0) + added_mins
                attendance.tea_start = None
                attendance.tea_end = None

        attendance.total_break_minutes = (
            (attendance.lunch_minutes or 0) +
            (attendance.tea_minutes or 0)
        )

        db.session.commit()

        # Emit attendance_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            if employee:
                payload = {
                    "id": employee.id,
                    "user_id": employee.user_id,
                    "attendance_status": "Present" if not attendance.check_out else "Checked Out",
                    "check_in": attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None,
                    "check_out": attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None,
                    "working_hours": attendance.total_hours or 0.0,
                    "lunch_minutes": attendance.lunch_minutes or 0,
                    "tea_minutes": attendance.tea_minutes or 0,
                    "shift": employee.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Pending",
                    "checked_in": True if not attendance.check_out else False,
                    "lunch_break": attendance.lunch_break or False,
                    "tea_break": attendance.tea_break or False,
                    "tea_start": attendance.tea_start.isoformat() if attendance.tea_start else None,
                    "tea_end": attendance.tea_end.isoformat() if attendance.tea_end else None,
                    "is_paused": attendance.is_paused or False,
                    "paused_start": attendance.paused_start.isoformat() if attendance.paused_start else None,
                    "paused_minutes": attendance.paused_minutes or 0
                }
                socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit tea socket:", str(socket_err))

        return jsonify({
            "success": True
        })

    except Exception as e:

        print("TEA BREAK ERROR:", str(e))

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500

@attendance_bp.route(
    "/pause",
    methods=["POST", "PUT"]
)
@jwt_required()
def pause_attendance():

    try:

        data = request.json

        if str(get_jwt_identity()) != str(data.get("user_id")):
            return jsonify({
                "success": False,
                "error": "Unauthorized"
            }), 403

        employee = Employee.query.filter_by(user_id=data.get("user_id")).first()
        if employee:
            effective_mode = get_effective_work_mode(employee, get_ist_today())
            emp_base_mode = (employee.work_mode or "").strip().lower()
            is_flexible_employee = emp_base_mode in ("flexible", "pm", "hybrid")
            if effective_mode.lower() == "office" and not is_flexible_employee:
                payload_ip = (data.get("client_ip") or "").strip()
                client_ip = payload_ip if payload_ip else get_client_ip()
                if not is_office_network(client_ip):
                    return jsonify({
                        "success": False,
                        "error": "Timesheet pause/resume is only allowed from the office network for employees in Office mode."
                    }), 400

        attendance = Attendance.query.filter_by(
            user_id=data["user_id"],
            attendance_date=get_ist_today()
        ).order_by(
            Attendance.id.desc()
        ).first()

        if not attendance:
            return jsonify({
                "success": False,
                "error": "Attendance not found"
            }), 404

        # Verify they are currently checked in (web active or card active)
        web_active = (attendance.check_in is not None) and (attendance.check_out is None)
        card_active = (attendance.card_check_in is not None) and (attendance.card_check_out is None)
        if not (web_active or card_active):
            return jsonify({
                "success": False,
                "error": "User is not checked in or has already checked out."
            }), 400

        action = data.get("action")

        if action == "start":
            if attendance.lunch_break or attendance.tea_break:
                return jsonify({
                    "success": False,
                    "error": "Cannot pause while on active break (lunch/tea)."
                }), 400
            if attendance.is_paused:
                return jsonify({
                    "success": False,
                    "error": "Timesheet is already paused."
                }), 400

            attendance.is_paused = True
            attendance.paused_start = get_ist_now()

        elif action == "stop":
            if not attendance.is_paused:
                return jsonify({
                    "success": False,
                    "error": "Timesheet is not currently paused."
                }), 400

            attendance.is_paused = False
            paused_end = get_ist_now()

            if attendance.paused_start:
                added_mins = int((paused_end - attendance.paused_start).total_seconds() / 60)
                attendance.paused_minutes = (attendance.paused_minutes or 0) + added_mins
                attendance.paused_start = None

        db.session.commit()

        # Emit attendance_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            if employee:
                payload = {
                    "id": employee.id,
                    "user_id": employee.user_id,
                    "attendance_status": "Present" if not attendance.check_out else "Checked Out",
                    "check_in": attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None,
                    "check_out": attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None,
                    "working_hours": attendance.total_hours or 0.0,
                    "lunch_minutes": attendance.lunch_minutes or 0,
                    "tea_minutes": attendance.tea_minutes or 0,
                    "paused_minutes": attendance.paused_minutes or 0,
                    "shift": employee.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Pending",
                    "checked_in": True if not attendance.check_out else False,
                    "lunch_break": attendance.lunch_break or False,
                    "tea_break": attendance.tea_break or False,
                    "is_paused": attendance.is_paused or False,
                    "paused_start": attendance.paused_start.isoformat() if attendance.paused_start else None
                }
                socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit pause socket:", str(socket_err))

        return jsonify({
            "success": True,
            "is_paused": attendance.is_paused,
            "paused_minutes": attendance.paused_minutes
        })

    except Exception as e:

        print("PAUSE ATTENDANCE ERROR:", str(e))

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500

def is_date_week_off(d):
    """
    S4Carlisle week-off rules:
    - Sundays (weekday == 6) are week-offs
    - 2nd and 4th Saturdays of the month are week-offs
    - 1st, 3rd, and 5th Saturdays are working days
    """
    if d.weekday() == 6:
        return True
    if d.weekday() == 5:
        # Calculate which Saturday of the month it is
        sat_count = 0
        for day_num in range(1, d.day + 1):
            from datetime import date
            if date(d.year, d.month, day_num).weekday() == 5:
                sat_count += 1
        if sat_count in (2, 4):
            return True
    return False

@attendance_bp.route("/check-holiday-or-weekoff", methods=["GET"])
@jwt_required()
def check_holiday_or_weekoff():
    try:
        from models.employee import Employee
        user_id = get_jwt_identity()
        employee = Employee.query.filter_by(user_id=int(user_id)).first()
        if not employee:
            return jsonify({"success": False, "message": "Employee not found"}), 404

        # Managers / Team Leads / Admins are not eligible for 12h Overtime Compensation
        user = User.query.get(int(user_id))
        user_access = (getattr(user, "access_level", "") or "").lower()
        user_role = (getattr(user, "role", "") or "").lower()
        emp_desig = (getattr(employee, "designation", "") or "").lower()

        is_mgr = any(k in user_access for k in ["manager", "team_lead", "service_manager", "lead", "admin"]) or                  any(k in user_role for k in ["manager", "team_lead", "service_manager", "lead", "admin"]) or                  any(k in emp_desig for k in ["manager", "lead", "admin"])

        if is_mgr:
            return jsonify({
                "success": False,
                "eligible": False,
                "is_manager": True,
                "message": "Overtime compensation is applicable for employees only, not managers."
            }), 200
            
        today = get_ist_today()
        
        # Check holiday override
        from models.holiday import Holiday, HolidayOverride
        override = HolidayOverride.query.filter_by(date=today).first()
        is_holiday = False
        is_week_off = False
        holiday_name = None
        
        if override:
            if override.override_type == "Holiday":
                is_holiday = True
                holiday_name = override.name or "Holiday"
            elif override.override_type == "Weekly Off":
                is_week_off = True
                holiday_name = override.name or "Weekly Off"
        else:
            holiday = Holiday.query.filter_by(date=today).first()
            if holiday:
                is_holiday = True
                holiday_name = holiday.name
            elif is_date_week_off(today):
                is_week_off = True
                
        # Check if already has a pending or approved one day wages request for today
        from models.shift_request import ShiftRequest
        existing_wages = ShiftRequest.query.filter(
            ShiftRequest.employee_id == employee.employee_id,
            ShiftRequest.request_type == "One Day Wages",
            ShiftRequest.status.in_(["Pending", "Approved"]),
            ShiftRequest.from_date <= today,
            ShiftRequest.to_date >= today
        ).first()
        
        return jsonify({
            "success": True,
            "is_holiday_or_weekoff": is_holiday or is_week_off,
            "reason": holiday_name or ("Weekend Weekoff" if is_week_off else None),
            "already_requested": existing_wages is not None
        }), 200
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500

@attendance_bp.route("/check-overtime-odw-eligibility", methods=["GET"])
@jwt_required()
def check_overtime_odw_eligibility():
    """
    Checks if employee qualifies for Overtime ODW Benefit based on 12-hour days worked:
    - 3 days of 12 hours = +1.0 Day Salary (ODW)
    - 5 days of 12 hours = +1.5 Days Salary (ODW)
    - 6+ days of 12 hours = +2.0 Days Salary (ODW)
    Payroll cycle: 25th to 24th
    Present days remain 'Present'; ODW is credited as a separate additional wage claim.
    """
    try:
        from models.shift_request import ShiftRequest

        user_id = get_jwt_identity()
        req_emp_id = request.args.get("employee_id")
        if req_emp_id:
            employee = Employee.query.filter(
                Employee.employee_id == str(req_emp_id).strip()
            ).first()
            if employee and employee.user_id:
                user_id = employee.user_id
        else:
            employee = Employee.query.filter_by(user_id=int(user_id)).first()

        if not employee:
            return jsonify({"success": False, "message": "Employee not found"}), 404

        # Payroll cycle: 25th to 24th (use requested month/year if provided, else current IST cycle)
        req_month = request.args.get("month")
        req_year = request.args.get("year")
        if req_month and req_year and str(req_month).isdigit() and str(req_year).isdigit():
            m = int(req_month)
            y = int(req_year)
            if 1 <= m <= 12:
                cycle_end = date(y, m, 24)
                if m == 1:
                    cycle_start = date(y - 1, 12, 25)
                else:
                    cycle_start = date(y, m - 1, 25)
            else:
                ist_today = datetime.now(ZoneInfo("Asia/Kolkata")).date()
                y, m, d = ist_today.year, ist_today.month, ist_today.day
                if d >= 25:
                    cycle_start = ist_today.replace(day=25)
                    cycle_end = ist_today.replace(year=y + 1, month=1, day=24) if m == 12 else ist_today.replace(month=m + 1, day=24)
                else:
                    cycle_start = ist_today.replace(year=y - 1, month=12, day=25) if m == 1 else ist_today.replace(month=m - 1, day=25)
                    cycle_end = ist_today.replace(day=24)
        else:
            ist_today = datetime.now(ZoneInfo("Asia/Kolkata")).date()
            y, m, d = ist_today.year, ist_today.month, ist_today.day

            if d >= 25:
                cycle_start = ist_today.replace(day=25)
                if m == 12:
                    cycle_end = ist_today.replace(year=y + 1, month=1, day=24)
                else:
                    cycle_end = ist_today.replace(month=m + 1, day=24)
            else:
                if m == 1:
                    cycle_start = ist_today.replace(year=y - 1, month=12, day=25)
                else:
                    cycle_start = ist_today.replace(month=m - 1, day=25)
                cycle_end = ist_today.replace(day=24)

        # Query all attendance records for this user in this payroll cycle and check net, gross, or card hours >= 12.0
        cycle_records = Attendance.query.filter(
            Attendance.user_id == int(user_id),
            Attendance.attendance_date >= cycle_start,
            Attendance.attendance_date <= cycle_end,
        ).order_by(Attendance.attendance_date.asc()).all()

        qualifying_days = []
        for att in cycle_records:
            net_hrs = float(att.total_hours or 0.0)
            gross_hrs = (att.check_out - att.check_in).total_seconds() / 3600.0 if (att.check_in and att.check_out) else 0.0
            card_hrs = float(att.card_working_hours or 0.0)
            effective_hrs = max(net_hrs, gross_hrs, card_hrs)
            if effective_hrs < 12.0:
                continue
            ci = att.check_in.strftime("%I:%M %p") if att.check_in else (att.card_check_in.strftime("%I:%M %p") if att.card_check_in else "")
            co = att.check_out.strftime("%I:%M %p") if att.check_out else (att.card_check_out.strftime("%I:%M %p") if att.card_check_out else "")
            hrs = round(effective_hrs, 2)
            qualifying_days.append({
                "date": str(att.attendance_date),
                "total_hours": hrs,
                "check_in": ci,
                "check_out": co,
            })

        qualifying_count = len(qualifying_days)

        # Calculate compensation based on tier policy:
        # 3 days = 1.0 day salary
        # 5 days = 1.5 days salary
        # 6+ days = 2.0 days salary
        compensation_days = 0.0
        if qualifying_count >= 6:
            compensation_days = 2.0
        elif qualifying_count >= 5:
            compensation_days = 1.5
        elif qualifying_count >= 3:
            compensation_days = 1.0

        # Check all One Day Wages requests for this employee in this cycle
        # Find which specific 12-hour dates have ALREADY been approved or are pending
        import re
        odw_requests = ShiftRequest.query.filter(
            ShiftRequest.employee_id.in_([employee.employee_id, employee.id]),
            ShiftRequest.request_type == "One Day Wages",
            ShiftRequest.from_date >= cycle_start,
            ShiftRequest.to_date <= cycle_end
        ).order_by(ShiftRequest.id.desc()).all()

        approved_dates = set()
        pending_dates = set()
        pending_request_exists = False
        latest_status = None

        for req in odw_requests:
            if not latest_status:
                latest_status = req.status
            is_ot = "Overtime Compensation" in (req.reason or "") or "Day(s) ODW" in (req.requested_shift or "")
            if is_ot:
                found_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', req.reason or ''))
                if req.status == "Approved":
                    approved_dates.update(found_dates)
                elif req.status == "Pending":
                    pending_dates.update(found_dates)
                    pending_request_exists = True
            else:
                # Standard single-day ODW
                if req.from_date:
                    d_str = str(req.from_date)
                    if req.status == "Approved":
                        approved_dates.add(d_str)
                    elif req.status == "Pending":
                        pending_dates.add(d_str)

        # Annotate each qualifying day with its status
        # Only dates that are ALREADY approved or pending are blocked from re-applying
        annotated_qualifying_days = []
        unclaimed_count = 0
        for item in qualifying_days:
            d_str = item["date"]
            if d_str in approved_dates:
                status_label = "Approved"
                is_blocked = True
            elif d_str in pending_dates:
                status_label = "Pending"
                is_blocked = True
            else:
                status_label = "Available"
                is_blocked = False
                unclaimed_count += 1

            annotated_qualifying_days.append({
                **item,
                "status": status_label,
                "is_blocked": is_blocked
            })

        # Dynamically recalculate compensation based on available (unclaimed) qualifying days
        compensation_days = 0.0
        if unclaimed_count >= 6:
            compensation_days = 2.0
        elif unclaimed_count >= 5:
            compensation_days = 1.5
        elif unclaimed_count >= 3:
            compensation_days = 1.0

        # If all qualifying days are already approved, or a pending request covers them
        all_claimed = (unclaimed_count < 3 and len(approved_dates) > 0)
        already_requested = pending_request_exists or (unclaimed_count == 0 and len(qualifying_days) > 0)

        return jsonify({
            "success": True,
            "eligible": unclaimed_count >= 3 or qualifying_count >= 3,
            "qualifying_count": qualifying_count,
            "unclaimed_count": unclaimed_count,
            "compensation_days": compensation_days,
            "cycle_start": str(cycle_start),
            "cycle_end": str(cycle_end),
            "qualifying_days": annotated_qualifying_days,
            "approved_dates": list(approved_dates),
            "already_requested": already_requested,
            "existing_status": latest_status if already_requested else None
        }), 200
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"success": False, "error": str(e)}), 500

@attendance_bp.route("/history/<int:user_id>")
def attendance_history(user_id):

    employee = Employee.query.filter_by(user_id=user_id).first() or Employee.query.filter_by(employee_id=str(user_id)).first() or Employee.query.get(user_id)
    if not employee:
        return jsonify([])

    # Use the employee's actual user_id for attendance queries, not the URL parameter
    # (the URL parameter might be an employee_id code, not a user_id)
    user_id = employee.user_id if employee.user_id else user_id

    today = get_ist_today()
    joining = employee.joining_date
    result = []

    # Read start_date from query parameters (format: YYYY-MM-DD)
    start_date_param = request.args.get("start_date")
    start_date_val = None
    if start_date_param:
        try:
            start_date_val = datetime.strptime(start_date_param, "%Y-%m-%d").date()
        except ValueError:
            start_date_val = None

    if not start_date_val:
        # Default to current cycle start date
        if today.day >= 25:
            start_date_val = date(today.year, today.month, 25)
        else:
            if today.month == 1:
                start_date_val = date(today.year - 1, 12, 25)
            else:
                start_date_val = date(today.year, today.month - 1, 25)

    # Cycle runs from start_date_val to 24th of next month
    if start_date_val.month == 12:
        end_date_limit = date(start_date_val.year + 1, 1, 24)
    else:
        end_date_limit = date(start_date_val.year, start_date_val.month + 1, 24)

    # Include today's date in the history data
    end_date = min(today, end_date_limit)

    # Fetch holidays and overrides within range
    from models.holiday import Holiday, HolidayOverride
    holidays = Holiday.query.filter(Holiday.date >= start_date_val, Holiday.date <= end_date).all()
    overrides = HolidayOverride.query.filter(HolidayOverride.date >= start_date_val, HolidayOverride.date <= end_date).all()
    
    holiday_dict = {
        (h.date.date() if hasattr(h.date, "date") else h.date): h.name
        for h in holidays
    }
    override_dict = {
        (o.date.date() if hasattr(o.date, "date") else o.date): (o.override_type, o.name)
        for o in overrides
    }

    from models.leave import LeaveRequest as LR
    leaves_batch = LR.query.filter(
        LR.employee_id == employee.employee_id,
        LR.request_type == "Leave",
        LR.status == "Approved",
        LR.from_date <= end_date,
        LR.to_date >= start_date_val
    ).all()

    from models.shift_request import ShiftRequest
    emp_code = None
    if employee.employee_id:
        try:
            emp_code = int(employee.employee_id)
        except (ValueError, TypeError):
            pass

    wfh_dates_set = set()
    try:
        wfh_query = ShiftRequest.query.filter(
            ShiftRequest.employee_id == emp_code,
            ShiftRequest.status == "Approved"
        )
        all_shift_reqs = wfh_query.all()
        for w in all_shift_reqs:
            req_type = (w.request_type or "").strip().upper()
            req_mode = (w.requested_work_mode or "").strip().upper()
            if req_type == "WFH" or req_mode == "WFH":
                w_from = w.from_date
                w_to = w.to_date or w.from_date
                if hasattr(w_from, "date"):
                    w_from = w_from.date()
                if hasattr(w_to, "date"):
                    w_to = w_to.date()
                if w_from and w_to:
                    w_start = max(start_date_val, w_from)
                    w_end = min(end_date, w_to)
                    cur_w = w_start
                    while cur_w <= w_end:
                        wfh_dates_set.add(cur_w)
                        cur_w += timedelta(days=1)
    except Exception as e:
        import traceback
        traceback.print_exc()

    is_permanent_wfh = (getattr(employee, "work_mode", None) == "WFH")

    if end_date >= start_date_val:
        num_days = (end_date - start_date_val).days + 1
        for i in range(num_days):
            current_date = end_date - timedelta(days=i)

            # Do not go before joining date if set
            if joining and current_date < joining:
                break

            record = Attendance.query.filter_by(
                user_id=user_id,
                attendance_date=current_date
            ).first()

            # Check for One Day Wages request covering this date (pick latest)
            from models.shift_request import ShiftRequest
            import re
            
            wages_candidates = ShiftRequest.query.filter(
                ShiftRequest.employee_id == emp_code,
                ShiftRequest.request_type == "One Day Wages",
                ShiftRequest.from_date <= current_date,
                ShiftRequest.to_date >= current_date
            ).order_by(ShiftRequest.id.desc()).all()

            wages_req = None
            is_ot_wage = False
            for w in wages_candidates:
                is_ot = "Overtime Compensation" in (w.reason or "") or "Day(s) ODW" in (w.requested_shift or "")
                if is_ot:
                    # Only treat as matching if current_date is in the explicitly claimed/approved 12-hour dates
                    ot_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', w.reason or ''))
                    if str(current_date) in ot_dates:
                        wages_req = w
                        is_ot_wage = True
                        break
                else:
                    wages_req = w
                    is_ot_wage = False
                    break

            wages_status = wages_req.status if wages_req else None
            wages_type = "overtime" if is_ot_wage else ("standard" if wages_req else None)
            is_weekend_or_holiday = is_date_week_off(current_date) or (current_date in holiday_dict)
            is_one_day_wages = (wages_req is not None and wages_req.status == "Approved")

            # Determine the effective shift for this date:
            # Priority: approved ShiftRequest covering date > record.shift_timing > employee.shift_timing
            approved_shift_req = ShiftRequest.query.filter(
                ShiftRequest.employee_id == emp_code,
                ShiftRequest.request_type == "Shift",
                ShiftRequest.status == "Approved",
                ShiftRequest.from_date <= current_date,
                ShiftRequest.to_date >= current_date
            ).order_by(ShiftRequest.created_at.desc()).first()
            effective_shift = (
                (approved_shift_req.requested_shift if approved_shift_req and approved_shift_req.requested_shift else None)
                or (record.shift_timing if record else None)
                or employee.shift_timing
                or "General Shift"
            )

            if record:
                is_today = (record.attendance_date == today)
                
                if record.check_out:
                    working_hours = record.total_hours or 0.0
                    check_out_str = record.check_out.strftime("%I:%M %p")
                elif is_today and record.check_in:
                    # Active check-in today: compute live working hours
                    now = get_ist_now()
                    elapsed_seconds = (now - record.check_in).total_seconds()
                    break_seconds = (record.total_break_minutes or 0) * 60
                    paused_seconds = (record.paused_minutes or 0) * 60
                    gap_seconds = (record.total_gap_minutes or 0) * 60
                    hours_decimal = max(elapsed_seconds - break_seconds - paused_seconds - gap_seconds, 0) / 3600
                    working_hours = int(hours_decimal * 100) / 100
                    check_out_str = "-"
                else:
                    # Past date with missing checkout
                    working_hours = record.total_hours or 0.0
                    check_out_str = "-"

                # Calculate gross total hours (Web Entry ONLY)
                eff_in = record.check_in
                eff_out = record.check_out
                paused_seconds_gross = (record.paused_minutes or 0) * 60
                gap_seconds_gross = (record.total_gap_minutes or 0) * 60
                
                if eff_in and eff_out:
                    gross_sec = (eff_out - eff_in).total_seconds() - paused_seconds_gross - gap_seconds_gross
                    gross_hours = max(gross_sec, 0) / 3600
                elif eff_in and is_today:
                    now_time = get_ist_now()
                    gross_sec = (now_time - eff_in).total_seconds() - paused_seconds_gross - gap_seconds_gross
                    gross_hours = max(gross_sec, 0) / 3600
                else:
                    gross_hours = 0.0
                gross_hours = int(gross_hours * 100) / 100

                # Determine if employee is in PM mode
                emp_work_mode = (employee.work_mode or "Office").strip().upper()
                rec_work_mode = (getattr(record, "work_mode", None) or "").strip().upper()
                is_pm_emp = (emp_work_mode == "PM") or (rec_work_mode == "PM")
                is_pm_wfh = is_pm_emp and (rec_work_mode == "WFH")

                # Derive display status
                display_status = record.status
                card_hrs_val = record.card_working_hours or 0.0

                if is_pm_emp and not is_pm_wfh:
                    # PM Mode - Office / WFO: Biometric is strictly preferred
                    # If card check-in exists, base status primarily on biometric hours
                    if record.card_check_in or card_hrs_val > 0:
                        if card_hrs_val < 6.0:
                            display_status = "Half Day"
                        else:
                            display_status = "Present"
                    elif not display_status or display_status in ("Checked Out", "Check In"):
                        if gross_hours < 4.0:
                            display_status = "Absent"
                        elif gross_hours < 6.0:
                            display_status = "Half Day"
                        else:
                            display_status = "Present"
                elif is_pm_wfh:
                    # PM Mode - WFH: Follows normal 8h/9h web checkin logic
                    if not display_status or display_status in ("Checked Out", "Check In"):
                        is_weekend = record.attendance_date.weekday() >= 5
                        req_hours = 8.0 if is_weekend else 9.0
                        if gross_hours < 4.0:
                            display_status = "Absent"
                        elif gross_hours < req_hours:
                            display_status = "Half Day"
                        else:
                            display_status = "Present"
                elif not display_status or display_status in ("Checked Out", "Check In"):
                    is_weekend = record.attendance_date.weekday() >= 5
                    is_holiday = False
                    if override_dict.get(record.attendance_date) and override_dict.get(record.attendance_date)[0] == "Holiday":
                        is_holiday = True
                    elif record.attendance_date in holiday_dict:
                        is_holiday = True

                    is_weekoff = is_date_week_off(record.attendance_date)
                    if is_holiday or is_weekoff:
                        req_hours = 7.0
                    elif record.attendance_date.weekday() == 5:
                        req_hours = 8.0
                    else:
                        req_hours = 9.0
                    if gross_hours < 4.0:
                        display_status = "Absent"
                    elif gross_hours < req_hours:
                        display_status = "Half Day"
                    else:
                        display_status = "Present"

                # If employee has checked in but not checked out today, keep 'Check In'
                if record.check_in and not record.check_out and not record.card_check_out and is_today:
                    display_status = "Check In"

                # Override: if the day is a weekend or holiday and no check-in exists,
                # show the correct label instead of a stale "Absent" stored in DB.
                if not record.check_in and not record.card_check_in:
                    override = override_dict.get(current_date)
                    if override:
                        if override[0] == "Holiday":
                            display_status = "Holiday"
                    elif current_date in holiday_dict:
                        display_status = "Holiday"
                    elif is_date_week_off(current_date):
                        display_status = "Week Off"

                # Check for approved Permission on this date
                perm_reqs = LR.query.filter(
                    LR.employee_id == employee.employee_id,
                    LR.request_type == "Permission",
                    LR.status == "Approved",
                    LR.permission_date == current_date
                ).all()

                has_permission = False
                permission_label = ""
                perm_hours = 0
                actual_working_hours = working_hours
                
                def _fmt(t):
                    h = t.hour; ampm = "AM" if h < 12 else "PM"; h12 = h % 12 or 12
                    return f"{h12:02d}:{t.minute:02d} {ampm}"
                    
                perm_labels = []
                for perm_req in perm_reqs:
                    if perm_req.from_time and perm_req.to_time:
                        has_permission = True
                        ft = perm_req.from_time
                        tt = perm_req.to_time
                        perm_seconds = (tt.hour * 3600 + tt.minute * 60) - (ft.hour * 3600 + ft.minute * 60)
                        perm_hours += max(perm_seconds, 0) / 3600
                        perm_labels.append(f"{_fmt(ft)} – {_fmt(tt)}")
                        
                if has_permission:
                    virtual_working_hours = actual_working_hours + perm_hours
                    effective_gross_hours = gross_hours + perm_hours
                    permission_label = ", ".join(perm_labels)

                    if is_pm_emp and not is_pm_wfh:
                        # In PM WFO mode, approved permission hours add directly to biometric hours
                        effective_card_hours = card_hrs_val + perm_hours
                        if effective_card_hours >= 6.0:
                            display_status = "Present"
                        elif effective_card_hours >= 3.0 and display_status == "Absent":
                            display_status = "Half Day"
                    elif is_pm_wfh:
                        # In PM WFH mode, approved permission hours add to web hours against normal 8h/9h
                        is_weekend = current_date.weekday() >= 5
                        req_hours = 8.0 if is_weekend else 9.0
                        if effective_gross_hours >= req_hours:
                            display_status = "Present"
                        elif effective_gross_hours >= 4.0 and display_status == "Absent":
                            display_status = "Half Day"
                    else:
                        # Standard employee re-evaluation
                        is_weekend = current_date.weekday() >= 5
                        is_holiday = False
                        if override_dict.get(current_date) and override_dict.get(current_date)[0] == "Holiday":
                            is_holiday = True
                        elif current_date in holiday_dict:
                            is_holiday = True

                        is_weekoff = is_date_week_off(current_date)
                        if is_holiday or is_weekoff:
                            req_hours = 7.0
                        elif current_date.weekday() == 5:
                            req_hours = 8.0
                        else:
                            req_hours = 9.0
                        eff_h = max(virtual_working_hours, effective_gross_hours)
                        if eff_h >= req_hours:
                            display_status = "Present"
                        elif eff_h >= 4.0 and display_status == "Absent":
                            display_status = "Half Day"

                leave_details = [
                    {
                        "leave_type": leave.leave_type,
                        "reason": leave.reason,
                        "status": leave.status,
                        "total_days": leave.total_days
                    }
                    for leave in leaves_batch
                    if leave.from_date <= current_date and leave.to_date >= current_date
                ]

                # Universally determine if this record falls on a holiday or week off
                rec_is_holiday = False
                if override_dict.get(current_date) and override_dict.get(current_date)[0] == "Holiday":
                    rec_is_holiday = True
                elif current_date in holiday_dict:
                    rec_is_holiday = True
                rec_is_weekoff = is_date_week_off(current_date)

                result.append({
                    "id": record.id,
                    "date": record.attendance_date.strftime("%Y-%m-%d"),
                    "attendance_date": record.attendance_date.strftime("%Y-%m-%d"),
                    "attendance_date_formatted": record.attendance_date.strftime("%d %b %Y"),
                    "shift": effective_shift,
                    "checkIn": record.check_in.strftime("%I:%M %p") if record.check_in else "-",
                    "check_in": record.check_in.strftime("%I:%M %p") if record.check_in else "-",
                    "checkOut": check_out_str,
                    "check_out": check_out_str,
                    "workingHours": working_hours,
                    "working_hours": working_hours,
                    "gross_hours": gross_hours,
                    "grossHours": gross_hours,
                    "cardCheckIn": record.card_check_in.strftime("%I:%M %p") if record.card_check_in else "-",
                    "card_check_in": record.card_check_in.strftime("%I:%M %p") if record.card_check_in else "-",
                    "cardCheckOut": record.card_check_out.strftime("%I:%M %p") if record.card_check_out else "-",
                    "card_check_out": record.card_check_out.strftime("%I:%M %p") if record.card_check_out else "-",
                    "cardWorkingHours": record.card_working_hours or 0.0,
                    "card_working_hours": record.card_working_hours or 0.0,
                    "lunchMinutes": record.lunch_minutes,
                    "lunch_minutes": record.lunch_minutes,
                    "teaMinutes": record.tea_minutes,
                    "tea_minutes": record.tea_minutes,
                    "addedMinutes": getattr(record, "added_minutes", 0) or 0,
                    "added_minutes": getattr(record, "added_minutes", 0) or 0,
                    "remarks": getattr(record, "remarks", "") or "",
                    "totalBreak": record.total_break_minutes,
                    "total_break_minutes": record.total_break_minutes,
                    "status": display_status,
                    "used_weekly_grace": getattr(record, "used_weekly_grace", False),
                    "manager_status": record.manager_status or "Pending",
                    "reporting_manager": employee.reporting_manager or "",
                    "check_in_ip": record.check_in_ip,
                    "check_out_ip": record.check_out_ip,
                    "clarification_history": record.clarification_history or [],
                    "last_manager_comment": (record.clarification_history[-1]["comment"] if record.clarification_history and record.clarification_history[-1].get("sender_role") == "manager" else "") or "",
                    "is_one_day_wages": is_one_day_wages,
                    "wages_status": wages_status,
                    "wages_type": wages_type,
                    "has_permission": has_permission,
                    "permission_label": permission_label,
                    "permission_hours": perm_hours,
                    "permission_time": permission_label,
                    "is_regularization": bool(record.is_regularization),
                    "regularization_reason": record.regularization_reason or "",
                    "regularization_check_in": record.regularization_check_in.strftime("%I:%M %p") if record.regularization_check_in else "-",
                    "regularization_check_out": record.regularization_check_out.strftime("%I:%M %p") if record.regularization_check_out else "-",
                    "regularization_total_hours": record.regularization_total_hours or 0.0,
                    "leave_details": leave_details,
                    "is_holiday": rec_is_holiday,
                    "is_week_off": rec_is_weekoff,
                    "is_wfh": (current_date in wfh_dates_set) or is_permanent_wfh,
                    "is_wfh_day": (current_date in wfh_dates_set) or is_permanent_wfh,
                    "work_mode": getattr(employee, "work_mode", "") or "",
                    "is_pm_mode": bool((getattr(employee, "work_mode", "") or "").upper() == "PM"),
                })

            else:
                # Check normal calendar rules for virtual status
                status = "Absent"
                leave = None
                is_cancelled = False
                
                # 1. Check HolidayOverride first
                override = override_dict.get(current_date)
                if override:
                    if override[0] == "Holiday":
                        status = "Holiday"
                    else:
                        # override is "Working Day" -> check approved leaves or mark Absent
                        from models.leave import LeaveRequest
                        leave = LeaveRequest.query.filter(
                            LeaveRequest.employee_id == employee.employee_id,
                            LeaveRequest.status == "Approved",
                            LeaveRequest.from_date <= current_date,
                            LeaveRequest.to_date >= current_date
                        ).first()
                        
                        is_cancelled = False
                        if leave and leave.cancelled_dates:
                            is_cancelled = current_date.strftime("%Y-%m-%d") in leave.cancelled_dates
                            
                        status = ("Half Day" if (leave.total_days is not None and leave.total_days <= 0.5) else "Leave") if (leave and not is_cancelled) else "Absent"
                else:
                    # 2. Check Holiday table
                    if current_date in holiday_dict:
                        status = "Holiday"
                    # 3. Check Saturday/Sunday week-off logic
                    elif is_date_week_off(current_date):
                        status = "Week Off"
                    # 4. Check approved leaves
                    else:
                        from models.leave import LeaveRequest
                        leave = LeaveRequest.query.filter(
                            LeaveRequest.employee_id == employee.employee_id,
                            LeaveRequest.status == "Approved",
                            LeaveRequest.from_date <= current_date,
                            LeaveRequest.to_date >= current_date
                        ).first()
                        
                        is_cancelled = False
                        if leave and leave.cancelled_dates:
                            is_cancelled = current_date.strftime("%Y-%m-%d") in leave.cancelled_dates
                            
                        status = ("Half Day" if (leave.total_days is not None and leave.total_days <= 0.5) else "Leave") if (leave and not is_cancelled) else "Absent"

                # Build leave_details so frontend badge shows correct type (e.g. "Loss of Pay" not "Leave")
                virtual_leave_details = []
                virtual_is_lop = False
                if leave and not is_cancelled:
                    leave_type_lower = (leave.leave_type or "").lower()
                    virtual_is_lop = "loss of pay" in leave_type_lower or bool(__import__('re').search(r'\blop\b', leave_type_lower))
                    virtual_leave_details = [{
                        "leave_type": leave.leave_type or "Leave",
                        "total_days": leave.total_days,
                        "status": leave.status,
                        "reason": leave.reason or ""
                    }]

                result.append({
                    "id": f"virtual-{current_date.strftime('%Y-%m-%d')}",
                    "date": current_date.strftime("%Y-%m-%d"),
                    "attendance_date": current_date.strftime("%Y-%m-%d"),
                    "attendance_date_formatted": current_date.strftime("%d %b %Y"),
                    "shift": employee.shift_timing or "General Shift",
                    "checkIn": "-",
                    "check_in": "-",
                    "checkOut": "-",
                    "check_out": "-",
                    "workingHours": 0.0,
                    "working_hours": 0.0,
                    "total_hours": 0.0,
                    "cardCheckIn": "-",
                    "card_check_in": "-",
                    "cardCheckOut": "-",
                    "card_check_out": "-",
                    "cardWorkingHours": 0.0,
                    "card_working_hours": 0.0,
                    "lunchMinutes": 0,
                    "lunch_minutes": 0,
                    "teaMinutes": 0,
                    "tea_minutes": 0,
                    "addedMinutes": 0,
                    "added_minutes": 0,
                    "totalBreak": 0,
                    "total_break_minutes": 0,
                    "status": status,
                    "is_lop": virtual_is_lop,
                    "leave_details": virtual_leave_details,
                    "used_weekly_grace": False,
                    "manager_status": "Pending",
                    "reporting_manager": employee.reporting_manager or "",
                    "clarification_history": [],
                    "last_manager_comment": "",
                    "is_one_day_wages": is_one_day_wages,
                    "wages_status": wages_status,
                    "wages_type": wages_type,
                    "regularization_check_in": "-",
                    "regularization_check_out": "-",
                    "regularization_total_hours": 0.0,
                    "is_holiday": status == "Holiday",
                    "is_week_off": status == "Week Off",
                    "is_wfh": (current_date in wfh_dates_set) or is_permanent_wfh,
                    "is_wfh_day": (current_date in wfh_dates_set) or is_permanent_wfh
                })

    return jsonify(result)


@attendance_bp.route("/", methods=["GET"])
def get_attendance():

    # Allow HR/Managers to query a specific date via ?date=YYYY-MM-DD
    date_param = request.args.get("date")
    if date_param:
        try:
            today = datetime.strptime(date_param, "%Y-%m-%d").date()
        except ValueError:
            today = get_ist_today()
    else:
        today = get_ist_today()

    cache_key = f"{ATTENDANCE_CACHE_PREFIX}:{_get_attendance_cache_ver()}:{today.isoformat()}"
    cached = cache_get_json(cache_key)
    if cached is not None:
        return jsonify(cached)

    all_employees = get_all_employees_cached()

    # Filter: exclude inactive employees ONLY if the query date is after their last_working_date
    employees = []
    for e in all_employees:
        if (e.status or "").lower() == "inactive":
            if e.is_active is False and e.last_working_date:
                lwd = e.last_working_date.date() if isinstance(e.last_working_date, datetime) else e.last_working_date
                if lwd < today:
                    continue  # Skip if date is after last_working_date
            else:
                continue  # Skip if status is inactive but no last_working_date
        employees.append(e)

    # Batch-load all attendance, leave/permission, and shift/WFH records for `today`
    # in 3 queries instead of ~870 N+1 queries per request.
    att_by_user = {
        a.user_id: a
        for a in Attendance.query.filter(Attendance.attendance_date == today).all()
    }

    leaves_by_emp = {}
    perms_by_emp = {}
    day_leave_rows = LeaveRequest.query.filter(
        LeaveRequest.status == "Approved",
        or_(
            and_(LeaveRequest.from_date <= today, LeaveRequest.to_date >= today),
            and_(LeaveRequest.request_type == "Permission", LeaveRequest.permission_date == today)
        )
    ).all()
    for lv in day_leave_rows:
        emp_code = lv.employee_id
        if not emp_code:
            continue
        if lv.from_date and lv.to_date and lv.from_date <= today <= lv.to_date:
            leaves_by_emp.setdefault(emp_code, []).append(lv)
        if lv.request_type == "Permission" and lv.permission_date == today:
            perms_by_emp.setdefault(emp_code, []).append(lv)

    wfh_by_emp = {}
    shift_by_emp = {}
    shift_rows = ShiftRequest.query.filter(
        ShiftRequest.status == "Approved",
        ShiftRequest.request_type.in_(["WFH", "Shift"]),
        ShiftRequest.from_date <= today,
        ShiftRequest.to_date >= today
    ).all()
    for sr in shift_rows:
        if not sr.employee_id:
            continue
        if sr.request_type == "WFH" and sr.employee_id not in wfh_by_emp:
            wfh_by_emp[sr.employee_id] = sr
        elif sr.request_type == "Shift" and sr.employee_id not in shift_by_emp:
            shift_by_emp[sr.employee_id] = sr

    ist_today = get_ist_today()
    ist_now = get_ist_now() if today == ist_today else None

    def fmt_time(t):
        h = t.hour
        ampm = "AM" if h < 12 else "PM"
        h12 = h % 12 or 12
        return f"{h12:02d}:{t.minute:02d} {ampm}"

    attendance_list = []

    for employee in employees:
        # Skip if date is prior to date of joining (D.O.J)
        if employee.joining_date and today < employee.joining_date:
            continue

        attendance = att_by_user.get(employee.user_id)

        if attendance:
            status = attendance.status

            eff_in = attendance.check_in
            eff_out = attendance.check_out
            paused_seconds_gross = (attendance.paused_minutes or 0) * 60
            gap_seconds_gross = (attendance.total_gap_minutes or 0) * 60

            if eff_in and eff_out:
                gross_sec = (eff_out - eff_in).total_seconds() - paused_seconds_gross - gap_seconds_gross
                gross_hours = max(gross_sec, 0) / 3600
            elif eff_in and ist_now is not None:
                gross_sec = (ist_now - eff_in).total_seconds() - paused_seconds_gross - gap_seconds_gross
                gross_hours = max(gross_sec, 0) / 3600
            else:
                gross_hours = 0.0

            gross_hours = int(gross_hours * 100) / 100

            if not status:
                is_weekend = attendance.attendance_date.weekday() >= 5
                req_hours = 8.0 if is_weekend else 9.0
                if gross_hours < 4.0:
                    status = "Absent"
                elif gross_hours < req_hours:
                    status = "Half Day"
                else:
                    status = "Present"

            # Override: if checked in but not yet checked out today, show 'Check In'
            if (attendance.check_in and not attendance.check_out
                    and not attendance.card_check_out
                    and today == ist_today):
                status = "Check In"

            card_hrs = attendance.card_working_hours or 0.0

            check_in = (
                attendance.check_in.strftime("%H:%M:%S")
                if attendance.check_in
                else "-"
            )

            check_out = (
                attendance.check_out.strftime("%H:%M:%S")
                if attendance.check_out
                else "-"
            )

            card_check_in = (
                attendance.card_check_in.strftime("%H:%M:%S")
                if attendance.card_check_in
                else "-"
            )

            card_check_out = (
                attendance.card_check_out.strftime("%H:%M:%S")
                if attendance.card_check_out
                else "-"
            )

            total_hours = attendance.total_hours or 0.0

        else:
            status = "Absent"
            check_in = "-"
            check_out = "-"
            card_check_in = "-"
            card_check_out = "-"
            total_hours = 0.0
            gross_hours = 0.0
            card_hrs = 0.0

        # Track leave details for complex badge rendering
        daily_leave_details = []
        if status in ("Absent", "Half Day"):
            leaves = leaves_by_emp.get(employee.employee_id, [])
            if leaves:
                total_leave_days = sum(l.total_days or 0.0 for l in leaves)
                if status == "Absent":
                    status = "Half Day" if total_leave_days <= 0.5 else "Leave"

                for lv in leaves:
                    daily_leave_details.append({
                        "leave_type": lv.leave_type or "",
                        "total_days": lv.total_days,
                        "reason": lv.reason or "",
                        "status": lv.status
                    })

        # Check for an approved Permission on this date and credit its hours
        permission_reqs = perms_by_emp.get(employee.employee_id, [])

        has_permission = False
        permission_label = ""
        actual_hours = total_hours or 0.0
        perm_hours = 0.0

        perm_labels = []
        for p_req in permission_reqs:
            if p_req.from_time and p_req.to_time:
                has_permission = True
                ft = p_req.from_time
                tt = p_req.to_time
                perm_seconds = (tt.hour * 3600 + tt.minute * 60) - (ft.hour * 3600 + ft.minute * 60)
                perm_hours += max(perm_seconds, 0) / 3600
                perm_labels.append(f"{fmt_time(ft)} – {fmt_time(tt)}")

        if has_permission:
            virtual_total_hours = actual_hours + perm_hours
            permission_label = ", ".join(perm_labels)

            # Re-evaluate status now that hours include permission credit virtually
            if status in ("Absent", "Half Day") and has_permission:
                if virtual_total_hours < 4.0:
                    status = "Absent"
                elif virtual_total_hours < 8.0:
                    status = "Half Day"
                else:
                    status = "Present"

        wfh_today = wfh_by_emp.get(employee.employee_id)
        shift_change_today = shift_by_emp.get(employee.employee_id)

        attendance_list.append({
            "user_id": employee.user_id,
            "employee_code": employee.employee_id,
            "employee_name": f"{employee.first_name} {employee.last_name}",
            "department": employee.department,
            "designation": employee.designation,
            "check_in": check_in,
            "check_out": check_out,
            "card_check_in": card_check_in,
            "card_check_out": card_check_out,
            "lunch_minutes": attendance.lunch_minutes if attendance else 0,
            "tea_minutes": attendance.tea_minutes if attendance else 0,
            "total_hours": total_hours,
            "attendance_date": str(today),
            "status": status,
            "leave_details": daily_leave_details,
            "used_weekly_grace": getattr(attendance, "used_weekly_grace", False) if attendance else False,
            "is_wfh": bool(wfh_today),
            "is_shift_changed": bool(shift_change_today),
            "check_in_ip": attendance.check_in_ip if attendance else None,
            "check_out_ip": attendance.check_out_ip if attendance else None,
            "has_permission": has_permission,
            "permission_label": permission_label,
            "permission_hours": perm_hours if has_permission else 0.0,
            "working_hours": total_hours,
            "gross_hours": gross_hours,
            "card_working_hours": card_hrs,
            "added_minutes": attendance.added_minutes if attendance else 0,
            "regularization_check_in": (
                attendance.regularization_check_in.strftime("%H:%M:%S")
                if (attendance and attendance.regularization_check_in)
                else "-"
            ),
            "regularization_check_out": (
                attendance.regularization_check_out.strftime("%H:%M:%S")
                if (attendance and attendance.regularization_check_out)
                else "-"
            ),
            "regularization_total_hours": (
                attendance.regularization_total_hours
                if attendance
                else 0.0
            ),
            "shift_timing": (
                shift_change_today.requested_shift
                if shift_change_today
                else (
                    attendance.shift_timing
                    if attendance and attendance.shift_timing
                    else employee.shift_timing or "General Shift"
                )
            )
        })

    cache_set_json(cache_key, attendance_list, ATTENDANCE_CACHE_TTL)
    return jsonify(attendance_list)

@attendance_bp.route("/generate-daily-attendance")
def generate_daily_attendance():

    today = date.today()

    users = User.query.filter_by(
        is_active=True
    ).all()

    count = 0

    for user in users:
        # Check if the employee joining date is set and in the future
        emp = Employee.query.filter_by(user_id=user.id).first()
        if emp and emp.joining_date and today < emp.joining_date:
            continue

        existing = Attendance.query.filter_by(
            user_id=user.id,
            attendance_date=today
        ).first()

        if not existing:

            attendance = Attendance(
                user_id=user.id,
                attendance_date=today,
                status="Absent"
            )

            db.session.add(attendance)
            count += 1

    db.session.commit()

    return jsonify({
        "success": True,
        "records_created": count
    })



def _get_period_attendance_records(days_count, include_card_fields=False):
    """Shared by /weekly and /monthly. Batches attendance/leave/shift-request
    lookups for the whole date range up front (instead of one query per
    employee per day) and looks them up from in-memory dicts inside the loop.
    """
    from models.leave import LeaveRequest
    from models.shift_request import ShiftRequest

    result = []

    end_date = date.today()
    start_date = end_date - timedelta(days=days_count - 1)

    # Filter: exclude inactive employees ONLY if ALL dates in range are after their last_working_date
    all_employees = get_all_employees_cached()
    employees = []
    for e in all_employees:
        if (e.status or "").lower() == "inactive":
            if e.is_active is False and e.last_working_date:
                lwd = e.last_working_date.date() if isinstance(e.last_working_date, datetime) else e.last_working_date
                if lwd < start_date:
                    continue  # Skip if entire range is after last_working_date
            else:
                continue  # Skip if status is inactive but no last_working_date
        employees.append(e)

    user_ids = [e.user_id for e in employees]
    leave_emp_ids = list({str(e.id) for e in employees} | {e.employee_id for e in employees if e.employee_id})
    shift_emp_ids = [e.employee_id for e in employees if e.employee_id]

    # BATCH FETCH: attendance across the whole date range
    attendances = Attendance.query.filter(
        Attendance.user_id.in_(user_ids),
        Attendance.attendance_date >= start_date,
        Attendance.attendance_date <= end_date
    ).all()
    attendance_by_key = {(a.user_id, a.attendance_date): a for a in attendances}

    # BATCH FETCH: approved leave requests overlapping the range
    leaves_by_employee = {}
    if leave_emp_ids:
        leaves = LeaveRequest.query.filter(
            LeaveRequest.employee_id.in_(leave_emp_ids),
            LeaveRequest.status == "Approved",
            LeaveRequest.from_date <= end_date,
            LeaveRequest.to_date >= start_date
        ).all()
        for lr in leaves:
            leaves_by_employee.setdefault(str(lr.employee_id), []).append(lr)

    # BATCH FETCH: approved WFH/Shift requests overlapping the range
    shift_requests_by_employee = {}
    if shift_emp_ids:
        shift_requests = ShiftRequest.query.filter(
            ShiftRequest.employee_id.in_(shift_emp_ids),
            ShiftRequest.status == "Approved",
            ShiftRequest.request_type.in_(["WFH", "Shift"]),
            ShiftRequest.from_date <= end_date,
            ShiftRequest.to_date >= start_date
        ).all()
        for sr in shift_requests:
            shift_requests_by_employee.setdefault(str(sr.employee_id), []).append(sr)

    for i in range(days_count):

        current_date = end_date - timedelta(days=i)

        for employee in employees:
            # Skip if date is prior to date of joining (D.O.J)
            if employee.joining_date and current_date < employee.joining_date:
                continue

            attendance = attendance_by_key.get((employee.user_id, current_date))

            if attendance:
                status = attendance.status
                if not status:
                    # Fallback to gross hours threshold check
                    eff_in = attendance.check_in or attendance.card_check_in
                    eff_out = attendance.check_out or attendance.card_check_out
                    if eff_in and eff_out:
                        gross_sec = (eff_out - eff_in).total_seconds()
                        gross_hours = max(gross_sec, 0) / 3600
                    elif eff_in and current_date == date.today():
                        now = get_ist_now()
                        gross_sec = (now - eff_in).total_seconds()
                        gross_hours = max(gross_sec, 0) / 3600
                    else:
                        gross_hours = 0.0
                    
                    is_weekend = current_date.weekday() >= 5
                    req_hours = 8.0 if is_weekend else 9.0
                    if gross_hours < 4.0:
                        status = "Absent"
                    elif gross_hours < req_hours:
                        status = "Half Day"
                    else:
                        status = "Present"

                card_check_in = (
                    attendance.card_check_in.strftime("%I:%M %p")
                    if attendance.card_check_in
                    else "-"
                )
                card_check_out = (
                    attendance.card_check_out.strftime("%I:%M %p")
                    if attendance.card_check_out
                    else "-"
                )
            else:
                status = "Absent"
                card_check_in = "-"
                card_check_out = "-"

            if status == "Absent":
                leave = None
                if employee.employee_id:
                    leave = next(
                        (lr for lr in leaves_by_employee.get(employee.employee_id, []) if lr.from_date <= current_date <= lr.to_date),
                        None
                    )
                if leave:
                    status = "Half Day" if (leave.total_days is not None and leave.total_days <= 0.5) else "Leave"

            emp_shift_requests = shift_requests_by_employee.get(employee.employee_id, []) if employee.employee_id else []

            wfh_today = next(
                (sr for sr in emp_shift_requests if sr.request_type == "WFH" and sr.from_date <= current_date <= sr.to_date),
                None
            )
            shift_change_today = next(
                (sr for sr in emp_shift_requests if sr.request_type == "Shift" and sr.from_date <= current_date <= sr.to_date),
                None
            )

            record = {

                "employee_code":
                    employee.employee_id,

                "employee_name":
                    f"{employee.first_name} {employee.last_name}",

                "team":
                    employee.department
                    if employee.department
                    else "-",

                "date":
                    current_date.strftime("%d-%m-%Y"),

                "check_in":
                    attendance.check_in.strftime("%I:%M %p")
                    if attendance and attendance.check_in
                    else "-",

                "check_out":
                    attendance.check_out.strftime("%I:%M %p")
                    if attendance and attendance.check_out
                    else "-",

                "total_hours":
                    attendance.total_hours
                    if attendance
                    else "-",

                "status": status,
                "is_wfh": bool(wfh_today),
                "is_shift_changed": bool(shift_change_today),

                "shift_timing":
                    shift_change_today.requested_shift
                    if shift_change_today
                    else (
                        attendance.shift_timing
                        if attendance and attendance.shift_timing
                        else (
                            employee.shift_timing
                            or "General Shift"
                        )
                    )
            }

            if include_card_fields:
                record["card_check_in"] = card_check_in
                record["card_check_out"] = card_check_out

            result.append(record)

    return result


@attendance_bp.route(
    "/weekly",
    methods=["GET"]
)
def get_weekly_attendance():

    try:
        result = _get_period_attendance_records(7, include_card_fields=True)
        return jsonify(result)

    except Exception as e:

        return jsonify({
            "error": str(e)
        }), 500


@attendance_bp.route(
    "/monthly",
    methods=["GET"]
)
def get_monthly_attendance():

    try:
        result = _get_period_attendance_records(30, include_card_fields=False)
        return jsonify(result)

    except Exception as e:

        return jsonify({
            "error": str(e)
        }), 500
    
@attendance_bp.route(
    "/available-months",
    methods=["GET"]
)
@auth_required
def get_available_months():
    try:
        # Get all distinct attendance dates in the database
        dates = db.session.query(Attendance.attendance_date).distinct().all()
        
        cycles = set()
        for d_tuple in dates:
            d = d_tuple[0]
            if not d:
                continue
            # Determine cycle month and year: day >= 25 is next month
            if d.day >= 25:
                if d.month == 12:
                    cycles.add((d.year + 1, 1))
                else:
                    cycles.add((d.year, d.month + 1))
            else:
                cycles.add((d.year, d.month))
                
        # Sort descending
        sorted_cycles = sorted(list(cycles), key=lambda x: (x[0], x[1]), reverse=True)
        
        results = []
        for y, m in sorted_cycles:
            dt = date(y, m, 1)
            results.append({
                "year": y,
                "month": m,
                "label": dt.strftime("%B %Y")
            })
            
        if not results:
            today = date.today()
            results.append({
                "year": today.year,
                "month": today.month,
                "label": today.strftime("%B %Y")
            })
            
        return jsonify(results)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@attendance_bp.route(
    "/export-monthly",
    methods=["GET"]
)
@auth_required
def export_monthly_attendance():

    try:

        wb = Workbook()

        ws = wb.active

        ws.title = "Attendance Report"

        month_param = request.args.get("month")
        year_param = request.args.get("year")
        
        if month_param and year_param:
            try:
                m = int(month_param)
                y = int(year_param)
                if m == 1:
                    start_date = date(y - 1, 12, 25)
                else:
                    start_date = date(y, m - 1, 25)
                end_date = date(y, m, 24)
            except ValueError:
                today = date.today()
                if today.month == 1:
                    start_date = date(today.year - 1, 12, 25)
                else:
                    start_date = date(today.year, today.month - 1, 25)
                end_date = date(today.year, today.month, 24)
        else:
            today = date.today()
            if today.month == 1:
                start_date = date(today.year - 1, 12, 25)
            else:
                start_date = date(today.year, today.month - 1, 25)
            end_date = date(today.year, today.month, 24)

        today_ist = get_ist_today()
        yesterday_ist = today_ist - timedelta(days=1)
        effective_end_date = min(end_date, yesterday_ist)

        def get_ordinal_suffix(day):
            if 11 <= day <= 13:
                return "th"
            return {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")

        # =====================================
        # STYLES
        # =====================================

        sky_blue_fill = PatternFill(
            fill_type="solid",
            fgColor="1F7A8C"  # Brand Primary Blue/Teal
        )

        yellow_fill = PatternFill(
            fill_type="solid",
            fgColor="FBBF24"  # Brand Yellow
        )

        leave_deduction_fill = PatternFill(
            fill_type="solid",
            fgColor="FDE68A"  # Brand Soft Yellow for leave highlight
        )

        white_font = Font(
            bold=True,
            color="FFFFFF",
            size=11
        )

        bold_font = Font(
            bold=True,
            size=11
        )

        thin_border = Border(
            left=Side(style="thin", color="CBD5E1"),
            right=Side(style="thin", color="CBD5E1"),
            top=Side(style="thin", color="CBD5E1"),
            bottom=Side(style="thin", color="CBD5E1")
        )

        # =====================================
        # TITLE
        # =====================================

        start_day_suff = f"{start_date.day}{get_ordinal_suffix(start_date.day)}"
        end_day_suff = f"{effective_end_date.day}{get_ordinal_suffix(effective_end_date.day)}"

        # Check team/department filter
        team_param = request.args.get("team") or request.args.get("team_id") or request.args.get("department")
        team_display = team_param.strip() if team_param and team_param.strip().lower() not in ["all", "all teams"] else ""

        # Merged A1:S1 for S4C Period Title
        ws.merge_cells("A1:S1")
        period_title_team = f" - {team_display}" if team_display else ""
        ws["A1"] = f"S4C{period_title_team} - Attendance for the period from {start_day_suff} {start_date.strftime('%B')} {start_date.year} to {end_day_suff} {effective_end_date.strftime('%B')} {effective_end_date.year}"
        ws["A1"].fill = sky_blue_fill
        ws["A1"].font = Font(bold=True, size=14, color="FFFFFF")
        ws["A1"].alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[1].height = 40

        # Merged A2:S2 for Summary Month Subtitle
        ws.merge_cells("A2:S2")
        summary_title_team = f" - {team_display}" if team_display else ""
        ws["A2"] = f"Attendance Summary {effective_end_date.strftime('%B %Y')}{summary_title_team}"
        ws["A2"].fill = sky_blue_fill
        ws["A2"].font = Font(bold=True, size=11, color="FFFFFF")
        ws["A2"].alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[2].height = 24

        # Merged A3:S3 for Attendance Cycle Date Range
        ws.merge_cells("A3:S3")
        ws["A3"] = f"Attendance Cycle : {start_date.strftime('%d-%b-%Y')} to {effective_end_date.strftime('%d-%b-%Y')}"
        ws["A3"].fill = yellow_fill
        ws["A3"].font = bold_font
        ws["A3"].alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[3].height = 24

        # Column headers (Row 5)
        headers = [
            "S.No",
            "Emp Code",
            "Emp Name",
            "D.O.J",
            "Designation",
            "Department",
            "No of Days in Cycle",
            "Total No of Days Worked",
            "No of Leaves Taken",
            "Previous PL",
            "After PL",
            "Previous CL/SL",
            "After CL/SL",
            "Paid Leave",
            "LOP",
            "Remarks",
            "Total ODW Days",
            "ODW Dates",
            "Late Deductions"
        ]

        ws.row_dimensions[5].height = 87

        for col_num, header in enumerate(headers, start=1):
            cell = ws.cell(row=5, column=col_num)
            cell.value = header
            cell.fill = sky_blue_fill
            cell.font = white_font
            cell.border = thin_border
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

        # =====================================
        # EMPLOYEE DATA
        # =====================================
        from routes.employees import is_manager_match

        manager_id = request.args.get("manager_id")
        current_user_id = get_jwt_identity()
        current_user = User.query.get(int(current_user_id)) if current_user_id else None
        is_hr_or_admin = current_user and current_user.access_level.lower() in ["admin", "hr"]

        def is_employee_valid_for_report(e):
            fname = (e.first_name or "").lower()
            lname = (e.last_name or "").lower()
            full_name = f"{fname} {lname}".strip()
            
            if "test" in fname or "test" in lname or full_name == "hr admin":
                return False

            if (e.status or "").lower() == "inactive":
                return False
            if e.is_active is False and e.last_working_date:
                lwd = e.last_working_date.date() if isinstance(e.last_working_date, datetime) else e.last_working_date
                if lwd < start_date:
                    return False
            return True

        if manager_id:
            manager_emp = Employee.query.filter_by(user_id=int(manager_id)).first()
            if manager_emp:
                manager_full_name = f"{manager_emp.first_name} {manager_emp.last_name}".strip()
                from routes.employees import get_all_reporting_employees_recursive
                all_cached = get_all_employees_cached()
                rec_reports = get_all_reporting_employees_recursive(manager_full_name, all_cached)
                employees = [e for e in rec_reports if is_employee_valid_for_report(e)]
            else:
                employees = []
        elif not is_hr_or_admin:
            if current_user:
                caller_emp = Employee.query.filter_by(user_id=current_user.id).first()
                if caller_emp:
                    manager_full_name = f"{caller_emp.first_name} {caller_emp.last_name}".strip()
                    from routes.employees import get_all_reporting_employees_recursive
                    all_cached = get_all_employees_cached()
                    rec_reports = get_all_reporting_employees_recursive(manager_full_name, all_cached)
                    employees = [e for e in rec_reports if is_employee_valid_for_report(e)]
                else:
                    employees = []
            else:
                employees = []
        else:
            employees = [e for e in get_all_employees_cached() if is_employee_valid_for_report(e)]

        # Helper to get employee team/department safely without AttributeError
        def get_emp_team_name(e):
            dept = getattr(e, "department", None) or ""
            if dept and str(dept).strip():
                return str(dept).strip()
            team_obj = getattr(e, "team", None)
            if team_obj:
                if isinstance(team_obj, str):
                    return team_obj.strip()
                team_name = getattr(team_obj, "name", None)
                if team_name:
                    return str(team_name).strip()
            return "General"

        # Filter by team/department if requested
        team_param = request.args.get("team") or request.args.get("team_id") or request.args.get("department")
        if team_param and team_param.strip() and team_param.strip().lower() not in ["all", "all teams"]:
            team_clean = team_param.strip().lower()
            employees = [
                e for e in employees
                if get_emp_team_name(e).lower() == team_clean
                or str(getattr(e, "team_id", "") or "").strip() == str(team_param).strip()
            ]

        if not team_display and employees:
            depts = set([get_emp_team_name(e) for e in employees if get_emp_team_name(e) and get_emp_team_name(e) != "General"])
            if len(depts) == 1:
                team_display = list(depts)[0]

        # Ensure header titles reflect team name
        if team_display:
            period_title_team = f" - {team_display}"
            ws["A1"] = f"S4C{period_title_team} - Attendance for the period from {start_day_suff} {start_date.strftime('%B')} {start_date.year} to {end_day_suff} {effective_end_date.strftime('%B')} {effective_end_date.year}"
            ws["A2"] = f"Attendance Summary {effective_end_date.strftime('%B %Y')}{period_title_team}"

        # Sort employees strictly by Emp Code in Ascending Order (e.g., 1043, 1288, 1452, 1755, 1829...)
        def get_emp_code_ascending_sort_key(e):
            code = getattr(e, "employee_id", None) or getattr(e, "user_id", "") or ""
            import re
            nums = re.findall(r'\d+', str(code))
            if nums:
                try:
                    return (0, int(nums[0]), str(code).lower())
                except ValueError:
                    pass
            try:
                return (0, int(code), str(code).lower())
            except (ValueError, TypeError):
                return (1, 999999, str(code).lower())

        employees = sorted(employees, key=get_emp_code_ascending_sort_key)

        # Fetch holidays and overrides within range
        from models.holiday import Holiday, HolidayOverride
        holidays = Holiday.query.filter(Holiday.date >= start_date, Holiday.date <= end_date).all()
        overrides = HolidayOverride.query.filter(HolidayOverride.date >= start_date, HolidayOverride.date <= end_date).all()
        
        holiday_dict = {h.date: h.name for h in holidays}
        override_dict = {o.date: (o.override_type, o.name) for o in overrides}

        row = 6

        def get_shift_start_time(shift_name):
            s = (shift_name or "").lower().strip()
            if "first" in s:
                return datetime.strptime("07:00", "%H:%M").time()
            elif "second" in s:
                return datetime.strptime("12:00", "%H:%M").time()
            elif "night" in s:
                return datetime.strptime("22:00", "%H:%M").time()
            else:
                return datetime.strptime("09:00", "%H:%M").time()

        for index, employee in enumerate(employees, start=1):

            attendance_records = Attendance.query.filter(
                Attendance.user_id == employee.user_id,
                Attendance.attendance_date >= start_date,
                Attendance.attendance_date <= effective_end_date
            ).all()

            attendance_by_date = {a.attendance_date: a for a in attendance_records}

            # Safely build list of string IDs for DB queries (character varying column)
            valid_emp_ids = [str(employee.employee_id)] if employee.employee_id else []

            # Map approved leaves covering the dates
            emp_leaves = LeaveRequest.query.filter(
                LeaveRequest.employee_id.in_(valid_emp_ids),
                LeaveRequest.status == "Approved",
                LeaveRequest.request_type == "Leave",
                LeaveRequest.from_date <= effective_end_date,
                LeaveRequest.to_date >= start_date
            ).all()

            # Retrieve employee's live leave balances from DB
            from models.leave import EmployeeLeaveBalance
            cl_sl_bal_recs = EmployeeLeaveBalance.query.filter(
                EmployeeLeaveBalance.employee_id == employee.id,
                func.lower(EmployeeLeaveBalance.leave_type).in_(["cl/sl", "cl / sl", "sl/cl", "sl / cl"])
            ).all()
            pl_bal_recs = EmployeeLeaveBalance.query.filter(
                EmployeeLeaveBalance.employee_id == employee.id,
                func.lower(EmployeeLeaveBalance.leave_type).in_(["pl", "privilege leave"])
            ).all()
            
            current_cl_sl_bal = sum(r.available or 0.0 for r in cl_sl_bal_recs)
            current_pl_bal = sum(r.available or 0.0 for r in pl_bal_recs)

            # Find all approved leaves starting from start_date (to reconstruct previous balance)
            future_leaves = LeaveRequest.query.filter(
                LeaveRequest.employee_id.in_(valid_emp_ids),
                LeaveRequest.status == "Approved",
                LeaveRequest.request_type == "Leave",
                LeaveRequest.from_date >= start_date
            ).all()

            future_cl_sl_taken = 0.0
            future_pl_taken = 0.0
            for l in future_leaves:
                l_type = (l.leave_type or "").lower()
                if "loss of pay" in l_type or "lop" in l_type or "unpaid" in l_type:
                    continue
                is_cl_sl = "casual" in l_type or "sick" in l_type or "cl/sl" in l_type or "cl / sl" in l_type
                is_pl = "privilege" in l_type or "pl" in l_type
                if is_cl_sl:
                    future_cl_sl_taken += l.total_days or 0.0
                elif is_pl:
                    future_pl_taken += l.total_days or 0.0

            previous_cl_sl = current_cl_sl_bal + future_cl_sl_taken
            previous_pl = current_pl_bal + future_pl_taken

            total_working_days = 0.0
            total_weekoffs = 0.0
            total_holidays = 0.0
            total_odw_days = 0.0

            cl_sl_taken = 0.0
            pl_taken = 0.0
            lop_leave_taken = 0.0
            unauthorized_absences = 0.0
            late_count = 0

            leave_dates = []
            lop_dates = []
            absent_dates = []

            from models.shift_request import ShiftRequest
            emp_wages = ShiftRequest.query.filter(
                ShiftRequest.employee_id.in_(valid_emp_ids),
                ShiftRequest.request_type == "One Day Wages",
                ShiftRequest.status == "Approved",
                ShiftRequest.from_date <= effective_end_date,
                ShiftRequest.to_date >= start_date
            ).all()

            # Map approved permissions for this employee within the period
            emp_permissions = LeaveRequest.query.filter(
                LeaveRequest.employee_id.in_(valid_emp_ids),
                LeaveRequest.status == "Approved",
                LeaveRequest.request_type == "Permission",
                LeaveRequest.permission_date <= effective_end_date,
                LeaveRequest.permission_date >= start_date
            ).all()

            emp_effective_end = effective_end_date
            if employee.is_active is False and employee.last_working_date:
                lwd = employee.last_working_date.date() if isinstance(employee.last_working_date, datetime) else employee.last_working_date
                if lwd < effective_end_date:
                    emp_effective_end = lwd

            if start_date > emp_effective_end:
                num_days_to_calculate = 0
            else:
                num_days_to_calculate = (emp_effective_end - start_date).days + 1

            odw_days_list = []
            standard_odw_dates = []
            standard_odw_days = 0.0
            overtime_odw_dates = []
            overtime_odw_days = 0.0
            
            # Separate standard single-day weekend/holiday ODW vs Overtime ODW Benefit
            import re
            standard_emp_wages = []
            overtime_emp_wages = []
            for w in emp_wages:
                is_ot = "Overtime Compensation" in (w.reason or "") or "Day(s) ODW" in (w.requested_shift or "")
                if is_ot:
                    overtime_emp_wages.append(w)
                else:
                    standard_emp_wages.append(w)

            # Process Overtime Compensation ODW requests:
            # Add approved compensation days (e.g. 1.0, 1.5, 2.0) and record the specific verified qualifying dates
            for ot_w in overtime_emp_wages:
                # Extract approved compensation days from requested_shift (e.g. '1 Day(s) ODW' or '1.5 Day(s) ODW')
                shift_text = ot_w.requested_shift or ot_w.current_shift or ""
                m_days = re.search(r"([\d\.]+)\s*Day", shift_text)
                ot_credited = 1.0
                if m_days:
                    try:
                        ot_credited = float(m_days.group(1))
                    except Exception:
                        ot_credited = 1.0
                total_odw_days += ot_credited
                overtime_odw_days += ot_credited

                # Extract the exact approved dates from reason (e.g. (2026-10-31, 2026-11-02, ...))
                m_dates = re.search(r"\(([\d\-,\s]+)\)", ot_w.reason or "")
                if m_dates:
                    for s in m_dates.group(1).split(","):
                        s = s.strip()
                        if s:
                            try:
                                d_obj = datetime.strptime(s, "%Y-%m-%d").date()
                                if d_obj not in overtime_odw_dates:
                                    overtime_odw_dates.append(d_obj)
                                if d_obj not in odw_days_list:
                                    odw_days_list.append(d_obj)
                            except Exception:
                                pass

            for i in range(num_days_to_calculate):
                d = start_date + timedelta(days=i)
                
                # Skip days prior to the employee's date of joining (D.O.J)
                if employee.joining_date and d < employee.joining_date:
                    continue
                
                # Check holiday/weekoff status
                is_holiday = False
                is_week_off = False
                override = override_dict.get(d)
                if override:
                    if override[0] == "Holiday":
                        is_holiday = True
                else:
                    if d in holiday_dict:
                        is_holiday = True
                    elif is_date_week_off(d):
                        is_week_off = True

                # Check if there is an approved leave request on this date
                day_leaves = [l for l in emp_leaves if l.from_date <= d and l.to_date >= d]
                total_day_leave_val = 0.0
                day_leave_breakdown = []

                for l in day_leaves:
                    l_val = 0.5 if (l.total_days is not None and l.total_days <= 0.5) else 1.0
                    allocated_val = min(l_val, max(0.0, 1.0 - total_day_leave_val))
                    if allocated_val <= 0.0:
                        continue
                    total_day_leave_val += allocated_val
                    
                    leave_type_lower = (l.leave_type or "").lower()
                    is_cl_sl = "casual" in leave_type_lower or "sick" in leave_type_lower or "cl/sl" in leave_type_lower or "cl / sl" in leave_type_lower
                    is_pl = "privilege" in leave_type_lower or "pl" in leave_type_lower
                    is_lop = "loss of pay" in leave_type_lower or "lop" in leave_type_lower or "unpaid" in leave_type_lower

                    day_leave_breakdown.append({
                        "val": allocated_val,
                        "is_half": (allocated_val <= 0.5),
                        "is_cl_sl": is_cl_sl,
                        "is_pl": is_pl,
                        "is_lop": is_lop
                    })

                # Check if there is an approved standard weekend/holiday one day wages request covering this date
                day_wages = [w for w in standard_emp_wages if w.from_date <= d and w.to_date >= d]
                is_odw = len(day_wages) > 0
                if is_odw:
                    total_odw_days += 1.0
                    standard_odw_days += 1.0
                    if d not in standard_odw_dates:
                        standard_odw_dates.append(d)
                    if d not in odw_days_list:
                        odw_days_list.append(d)

                att = attendance_by_date.get(d)
                
                # Late check-in detection
                if att:
                    eff_check_in = att.check_in or att.card_check_in
                    if eff_check_in:
                        # Determine shift timing for this day
                        approved_shift_req = ShiftRequest.query.filter(
                            ShiftRequest.employee_id.in_(valid_emp_ids),
                            ShiftRequest.request_type == "Shift",
                            ShiftRequest.status == "Approved",
                            ShiftRequest.from_date <= d,
                            ShiftRequest.to_date >= d
                        ).order_by(ShiftRequest.created_at.desc()).first()
                        
                        effective_shift = (
                            (approved_shift_req.requested_shift if approved_shift_req and approved_shift_req.requested_shift else None)
                            or att.shift_timing
                            or employee.shift_timing
                            or "General Shift"
                        )
                        
                        shift_start = get_shift_start_time(effective_shift)
                        start_dt = datetime.combine(eff_check_in.date(), shift_start)
                        grace_dt = start_dt + timedelta(minutes=15)
                        if eff_check_in > grace_dt:
                            late_count += 1

                if is_odw:
                    if is_holiday:
                        total_holidays += 1.0
                    elif is_week_off:
                        total_weekoffs += 1.0
                elif is_holiday:
                    if att and att.status == "Present":
                        total_working_days += 1.0
                    else:
                        total_holidays += 1.0
                elif is_week_off:
                    if att and att.status == "Present":
                        total_working_days += 1.0
                    else:
                        total_weekoffs += 1.0
                else:
                    # Normal working day
                    effective_status = att.status if att else None
                    if total_day_leave_val > 0.0:
                        # Prioritize approved leave(s)
                        # If total leaves on this day equal 1.0 (e.g. First Half + Second Half), mark is_day_half as False
                        is_day_half = (total_day_leave_val < 1.0)
                        for item in day_leave_breakdown:
                            item_val = item["val"]
                            item_is_half = is_day_half if total_day_leave_val >= 1.0 else item["is_half"]
                            if item["is_lop"]:
                                lop_leave_taken += item_val
                                if (d, item_is_half) not in lop_dates:
                                    lop_dates.append((d, item_is_half))
                            elif item["is_cl_sl"]:
                                cl_sl_taken += item_val
                                if (d, item_is_half) not in leave_dates:
                                    leave_dates.append((d, item_is_half))
                            elif item["is_pl"]:
                                pl_taken += item_val
                                if (d, item_is_half) not in leave_dates:
                                    leave_dates.append((d, item_is_half))
                        
                        # Process remaining day portion with attendance
                        remaining_day = max(0.0, 1.0 - total_day_leave_val)
                        if remaining_day > 0.0:
                            worked_hrs = (getattr(att, "total_hours", 0.0) or 0.0) if att else 0.0
                            gross_hrs = worked_hrs
                            if att and att.check_in and att.check_out:
                                gross_hrs = max((att.check_out - att.check_in).total_seconds() / 3600.0, 0.0)
                            added_hrs = ((getattr(att, "added_minutes", 0) or 0) / 60.0) if att else 0.0
                            # Calculate any approved permission hours for this date
                            day_perm_hrs = 0.0
                            for p in emp_permissions:
                                if p.permission_date == d and p.from_time and p.to_time:
                                    f_sec = p.from_time.hour * 3600 + p.from_time.minute * 60 + getattr(p.from_time, 'second', 0)
                                    t_sec = p.to_time.hour * 3600 + p.to_time.minute * 60 + getattr(p.to_time, 'second', 0)
                                    day_perm_hrs += max(t_sec - f_sec, 0) / 3600.0

                            effective_worked_hrs = max(worked_hrs, gross_hrs) + day_perm_hrs + added_hrs
                            # For PM mode employee, check card hours if available
                            emp_work_mode = (getattr(employee, "work_mode", None) or "").strip().upper()
                            card_hrs = (getattr(att, "card_working_hours", 0.0) or 0.0) if att else 0.0
                            effective_card_hrs = card_hrs + day_perm_hrs + added_hrs
                            has_punches = bool(att and (att.check_in or att.card_check_in or att.check_out or att.card_check_out))
                            
                            # A half-day worked portion requires at least 4.0 hours (worked/card + permission) to be counted as present
                            is_half_present = False
                            if att and has_punches:
                                if emp_work_mode == "PM" and (att.card_check_in or card_hrs > 0):
                                    is_half_present = (effective_card_hrs >= 4.0)
                                else:
                                    is_half_present = (effective_worked_hrs >= 4.0)

                            if is_half_present:
                                total_working_days += remaining_day
                            else:
                                unauthorized_absences += remaining_day
                                is_half_absent = (remaining_day <= 0.5)
                                if (d, is_half_absent) not in absent_dates:
                                    absent_dates.append((d, is_half_absent))
                    else:
                        # No approved leave
                        if att and effective_status == "Present":
                            total_working_days += 1.0
                        elif att and effective_status in ["Half Day", "Half Day Present"]:
                            total_working_days += 0.5
                            unauthorized_absences += 0.5
                            if (d, True) not in absent_dates:
                                absent_dates.append((d, True))
                        else:
                            unauthorized_absences += 1.0
                            if (d, False) not in absent_dates:
                                absent_dates.append((d, False))

            # Apply leave balance caps and split into paid vs unpaid LOP
            # CL/SL:
            if cl_sl_taken > previous_cl_sl:
                paid_cl_sl = previous_cl_sl
                lop_cl_sl = cl_sl_taken - previous_cl_sl
            else:
                paid_cl_sl = cl_sl_taken
                lop_cl_sl = 0.0
            
            # PL:
            if pl_taken > previous_pl:
                paid_pl = previous_pl
                lop_pl = pl_taken - previous_pl
            else:
                paid_pl = pl_taken
                lop_pl = 0.0

            after_cl_sl = max(previous_cl_sl - paid_cl_sl, 0.0)
            after_pl = max(previous_pl - paid_pl, 0.0)
            
            total_leaves_taken = cl_sl_taken + pl_taken + lop_leave_taken
            total_paid_leaves = paid_cl_sl + paid_pl
            total_lop_days = unauthorized_absences + lop_cl_sl + lop_pl + lop_leave_taken

            total_days_worked = total_working_days + total_weekoffs + total_holidays + total_paid_leaves
            
            emp_effective_end = effective_end_date
            if employee.last_working_date and employee.is_active is False:
                lwd = employee.last_working_date.date() if isinstance(employee.last_working_date, datetime) else employee.last_working_date
                emp_effective_end = min(effective_end_date, lwd)

            effective_start = max(start_date, employee.joining_date) if employee.joining_date else start_date
            if effective_start > emp_effective_end:
                total_days_cycle = 0
            else:
                total_days_cycle = (emp_effective_end - effective_start).days + 1

            # Format leave, lop, and absent remarks dynamically
            from collections import defaultdict
            def format_days_for_remarks(day_tuples):
                if not day_tuples:
                    return ""
                
                # Group by month
                by_month = defaultdict(list)
                for dt, is_half in day_tuples:
                    month_name = dt.strftime("%b")
                    suffix = " (Half)" if is_half else ""
                    day_suff = f"{dt.day}{get_ordinal_suffix(dt.day)}{suffix}"
                    by_month[month_name].append(day_suff)
                    
                month_parts = []
                for month_name, days in by_month.items():
                    if len(days) == 1:
                        month_parts.append(f"{days[0]} {month_name}")
                    elif len(days) == 2:
                        month_parts.append(f"{days[0]} and {days[1]} {month_name}")
                    else:
                        month_parts.append(f"{', '.join(days[:-1])} and {days[-1]} {month_name}")
                
                return " and ".join(month_parts)

            from openpyxl.cell.text import InlineFont
            from openpyxl.cell.rich_text import TextBlock, CellRichText

            default_inline_font = InlineFont(color="000000", rFont="Calibri", sz=11)
            absent_inline_font = InlineFont(color="E11D48", b=True, rFont="Calibri", sz=11)

            remark_items = []
            if leave_dates:
                sorted_leaves = sorted(leave_dates, key=lambda x: x[0])
                remark_items.append(("leave", f"Leave on {format_days_for_remarks(sorted_leaves)}"))
            if lop_dates:
                sorted_lop = sorted(lop_dates, key=lambda x: x[0])
                remark_items.append(("lop", f"LOP on {format_days_for_remarks(sorted_lop)}"))
            if absent_dates:
                sorted_absences = sorted(absent_dates, key=lambda x: x[0])
                remark_items.append(("absent", f"Absent on {format_days_for_remarks(sorted_absences)}"))

            if not remark_items:
                leave_remarks_val = ""
            elif any(k == "absent" for k, _ in remark_items):
                rich_blocks = []
                for idx, (k, text_str) in enumerate(remark_items):
                    prefix = "; " if idx > 0 else ""
                    if k == "absent":
                        if prefix:
                            rich_blocks.append(TextBlock(default_inline_font, prefix))
                        rich_blocks.append(TextBlock(absent_inline_font, text_str))
                    else:
                        rich_blocks.append(TextBlock(default_inline_font, prefix + text_str))
                leave_remarks_val = CellRichText(*rich_blocks)
            else:
                leave_remarks_val = "; ".join(text_str for _, text_str in remark_items)

            # Format ODW dates list with clear differentiation between standard ODW and Overtime ODW
            std_formatted_list = []
            for dt in sorted(standard_odw_dates):
                day_suff = f"{dt.day}{get_ordinal_suffix(dt.day)}"
                month_name = dt.strftime("%b")
                std_formatted_list.append(f"{day_suff} {month_name}")

            ot_formatted_list = []
            for dt in sorted(overtime_odw_dates):
                day_suff = f"{dt.day}{get_ordinal_suffix(dt.day)}"
                month_name = dt.strftime("%b")
                ot_formatted_list.append(f"{day_suff} {month_name}")

            odw_cell_lines = []
            if std_formatted_list and ot_formatted_list:
                odw_cell_lines.append(f"ODW: {', '.join(std_formatted_list)}")
                ot_days_label = f"{int(overtime_odw_days)} Days" if overtime_odw_days == int(overtime_odw_days) else f"{overtime_odw_days} Days"
                odw_cell_lines.append(f"Overtime ODW (+{ot_days_label}): {', '.join(ot_formatted_list)}")
            elif ot_formatted_list:
                ot_days_label = f"{int(overtime_odw_days)} Days" if overtime_odw_days == int(overtime_odw_days) else f"{overtime_odw_days} Days"
                odw_cell_lines.append(f"Overtime ODW (+{ot_days_label}): {', '.join(ot_formatted_list)}")
            elif std_formatted_list:
                odw_cell_lines.append(f"{', '.join(std_formatted_list)}")
            
            odw_cell_value = "\n".join(odw_cell_lines) if odw_cell_lines else "-"

            if total_odw_days > 0:
                odw_count_str = str(int(total_odw_days)) if total_odw_days == int(total_odw_days) else str(total_odw_days)
                oneday_wages_val = f"{odw_count_str} ({odw_cell_value})"
            else:
                oneday_wages_val = "0"

            # Set late deductions to 0 by default
            late_ded_str = "0"

            # Populate cells
            ws.cell(row=row, column=1).value = index
            ws.cell(row=row, column=2).value = employee.employee_id or employee.user_id
            ws.cell(row=row, column=3).value = f"{employee.first_name} {employee.last_name}"
            ws.cell(row=row, column=4).value = employee.joining_date.strftime("%d-%m-%Y") if employee.joining_date else ""
            ws.cell(row=row, column=5).value = employee.designation or "-"
            ws.cell(row=row, column=6).value = employee.department or "-"
            ws.cell(row=row, column=7).value = total_days_cycle
            ws.cell(row=row, column=8).value = total_days_worked
            ws.cell(row=row, column=9).value = total_leaves_taken
            ws.cell(row=row, column=10).value = previous_pl
            ws.cell(row=row, column=11).value = after_pl
            ws.cell(row=row, column=12).value = previous_cl_sl
            ws.cell(row=row, column=13).value = after_cl_sl
            ws.cell(row=row, column=14).value = total_paid_leaves
            ws.cell(row=row, column=15).value = total_lop_days
            ws.cell(row=row, column=16).value = leave_remarks_val
            ws.cell(row=row, column=17).value = int(total_odw_days) if total_odw_days == int(total_odw_days) else total_odw_days
            ws.cell(row=row, column=18).value = odw_cell_value
            ws.cell(row=row, column=19).value = late_ded_str

            # Highlight leave fields if leaves were deducted (subtracted)
            if after_pl < previous_pl:
                ws.cell(row=row, column=10).fill = leave_deduction_fill
                ws.cell(row=row, column=11).fill = leave_deduction_fill
            if after_cl_sl < previous_cl_sl:
                ws.cell(row=row, column=12).fill = leave_deduction_fill
                ws.cell(row=row, column=13).fill = leave_deduction_fill

            # Border and alignment (centered)
            for col in range(1, 20):
                c = ws.cell(row=row, column=col)
                c.border = thin_border
                val = c.value
                if val is not None and val != "" and not isinstance(val, CellRichText):
                    if isinstance(val, (int, float, date, datetime)) or (isinstance(val, str) and (val.isdigit() or val.startswith("EMP"))):
                        c.alignment = Alignment(horizontal="center", vertical="center")
                    else:
                        if col in [5, 6, 16, 18]:  # Designation (E), Department (F), Remarks (P), ODW Dates (R)
                            c.alignment = Alignment(vertical="center", wrap_text=True)
                        else:
                            c.alignment = Alignment(vertical="center")
                else:
                    if col in [5, 6, 16, 18]:
                        c.alignment = Alignment(vertical="center", wrap_text=True)
                    else:
                        c.alignment = Alignment(horizontal="center", vertical="center")

            row += 1

        # =====================================
        # AUTO WIDTH
        # =====================================
        for column_cells in ws.columns:
            length = max(
                len(str(cell.value))
                if cell.value
                else 0
                for cell in column_cells
            )
            ws.column_dimensions[get_column_letter(column_cells[0].column)].width = max(length + 5, 12)

        # Override specific columns with minimized compact widths
        ws.column_dimensions["A"].width = 6    # S.No
        ws.column_dimensions["B"].width = 10   # Emp Code
        ws.column_dimensions["C"].width = 20   # Emp Name
        ws.column_dimensions["E"].width = 20   # Designation
        ws.column_dimensions["F"].width = 15   # Department
        ws.column_dimensions["P"].width = 25   # Remarks
        ws.column_dimensions["R"].width = 32   # ODW Dates

        # Numeric columns set to width 7
        numeric_cols = ["G", "H", "I", "J", "K", "L", "M", "N", "O", "Q", "S"]
        for col_let in numeric_cols:
            ws.column_dimensions[col_let].width = 7

        # FREEZE PANES
        # =====================================
        ws.freeze_panes = "A6"

        # Hide empty columns T, U, V
        for col_let in ["T", "U", "V"]:
            ws.column_dimensions[col_let].hidden = True

        # Page Setup: Fit to 1 page wide
        ws.sheet_properties.pageSetUpPr.fitToPage = True
        ws.page_setup.fitToWidth = 1
        ws.page_setup.fitToHeight = 0

        # =====================================
        # FILTER
        # =====================================
        # ws.auto_filter.ref = f"A5:R{row-1}"
        ws.auto_filter.ref = f"A5:S{row-1}"

        # =========================================================
        # SHEET 2: BIOMETRIC DAILY ATTENDANCE MATRIX
        # =========================================================
        from datetime import time as dt_time
        from models.shift_request import ShiftRequest

        ws_bio = wb.create_sheet(title="Biometric")

        def fmt_clock_hours(val):
            try:
                f_val = float(val or 0.0)
            except (ValueError, TypeError):
                return "0h"
            if f_val <= 0:
                return "0h"
            total_minutes = int(round(f_val * 60))
            h = total_minutes // 60
            m = total_minutes % 60
            if m == 0:
                return f"{h}h"
            if h == 0:
                return f"{m}m"
            return f"{h}h {m}m"

        # Fills & Fonts for Biometric Sheet
        bio_present_fill = PatternFill(fill_type="solid", fgColor="DCFCE7")  # Soft Green
        bio_late_fill = PatternFill(fill_type="solid", fgColor="FEF3C7")     # Soft Amber
        bio_absent_fill = PatternFill(fill_type="solid", fgColor="FEE2E2")   # Soft Red
        bio_wfh_fill = PatternFill(fill_type="solid", fgColor="E0F2FE")      # Soft Light Blue
        bio_leave_fill = PatternFill(fill_type="solid", fgColor="FDE68A")    # Soft Yellow
        bio_weekoff_fill = PatternFill(fill_type="solid", fgColor="F1F5F9")  # Soft Slate
        bio_web_only_fill = PatternFill(fill_type="solid", fgColor="FCE7F3") # Soft Pink
        bio_holiday_work_fill = PatternFill(fill_type="solid", fgColor="CCFBF1") # Soft Teal

        bio_present_font = Font(size=8.5, color="166534", bold=True)
        bio_late_font = Font(size=8.5, color="92400E", bold=True)
        bio_absent_font = Font(size=8.5, color="991B1B", bold=True)
        bio_wfh_font = Font(size=8.5, color="0369A1", bold=True)
        bio_leave_font = Font(size=8.5, color="854D0E", bold=True)
        bio_default_font = Font(size=8.5, color="334155")
        bio_header_font = Font(bold=True, size=10, color="FFFFFF")

        # Cycle dates list
        cycle_dates = []
        cur_d = start_date
        while cur_d <= effective_end_date:
            cycle_dates.append(cur_d)
            cur_d += timedelta(days=1)


        # Base header columns
        base_cols = ["S.No", "Emp Code", "Emp Name", "Department", "Designation", "Work Mode"]
        date_col_headers = [f"{d.strftime('%d-%b')}\n({d.strftime('%a')})" for d in cycle_dates]
        summary_col_headers = ["Total Present", "Total Absent", "Total Late", "Total WFH", "Total Leave"]

        all_bio_headers = base_cols + date_col_headers + summary_col_headers
        total_bio_cols = len(all_bio_headers)
        last_bio_col_letter = get_column_letter(total_bio_cols)

        # Title Rows
        ws_bio.merge_cells(f"A1:{last_bio_col_letter}1")
        ws_bio["A1"] = f"S4C{period_title_team} - Biometric Daily Attendance for the period from {start_day_suff} {start_date.strftime('%B')} {start_date.year} to {end_day_suff} {effective_end_date.strftime('%B')} {effective_end_date.year}"
        ws_bio["A1"].fill = sky_blue_fill
        ws_bio["A1"].font = Font(bold=True, size=14, color="FFFFFF")
        ws_bio["A1"].alignment = Alignment(horizontal="center", vertical="center")
        ws_bio.row_dimensions[1].height = 40

        ws_bio.merge_cells(f"A2:{last_bio_col_letter}2")
        ws_bio["A2"] = f"Biometric Attendance Summary {effective_end_date.strftime('%B %Y')}{period_title_team}"
        ws_bio["A2"].fill = sky_blue_fill
        ws_bio["A2"].font = Font(bold=True, size=11, color="FFFFFF")
        ws_bio["A2"].alignment = Alignment(horizontal="center", vertical="center")
        ws_bio.row_dimensions[2].height = 24

        ws_bio.merge_cells(f"A3:{last_bio_col_letter}3")
        ws_bio["A3"] = f"Attendance Cycle : {start_date.strftime('%d-%b-%Y')} to {effective_end_date.strftime('%d-%b-%Y')}"
        ws_bio["A3"].fill = yellow_fill
        ws_bio["A3"].font = bold_font
        ws_bio["A3"].alignment = Alignment(horizontal="center", vertical="center")
        ws_bio.row_dimensions[3].height = 24

        # Header Row 5
        ws_bio.row_dimensions[5].height = 45
        for col_idx, h_text in enumerate(all_bio_headers, start=1):
            c = ws_bio.cell(row=5, column=col_idx)
            c.value = h_text
            c.fill = sky_blue_fill
            c.font = bio_header_font
            c.border = thin_border
            c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

        # Fill Data Rows for each employee
        bio_row = 6
        for index, employee in enumerate(employees, start=1):
            ws_bio.row_dimensions[bio_row].height = 36

            # Fixed Info
            emp_code = str(getattr(employee, "employee_id", None) or getattr(employee, "user_id", "") or "")
            emp_name = f"{employee.first_name} {employee.last_name or ''}".strip()
            dept_name = get_emp_team_name(employee)
            designation_name = getattr(employee, "designation", "") or ""

            emp_mode_raw = (getattr(employee, "work_mode", "") or "").strip()
            is_permanent_wfh = emp_mode_raw.lower() in ["wfh", "remote", "work from home", "home"] or "wfh" in emp_mode_raw.lower() or "remote" in emp_mode_raw.lower()
            display_work_mode = "Permanent WFH" if is_permanent_wfh else (emp_mode_raw if emp_mode_raw else "Office")

            ws_bio.cell(row=bio_row, column=1, value=index)
            ws_bio.cell(row=bio_row, column=2, value=emp_code)
            ws_bio.cell(row=bio_row, column=3, value=emp_name)
            ws_bio.cell(row=bio_row, column=4, value=dept_name)
            ws_bio.cell(row=bio_row, column=5, value=designation_name)
            ws_bio.cell(row=bio_row, column=6, value=display_work_mode)

            for c_i in range(1, 7):
                c = ws_bio.cell(row=bio_row, column=c_i)
                c.border = thin_border
                c.font = Font(size=9.5, bold=(c_i in [2, 3, 6]))
                if c_i == 6 and is_permanent_wfh:
                    c.font = Font(size=9.5, bold=True, color="0369A1")
                c.alignment = Alignment(horizontal="center" if c_i in [1, 2, 6] else "left", vertical="center")

            # Fetch data for this employee
            attendance_records = Attendance.query.filter(
                Attendance.user_id == employee.user_id,
                Attendance.attendance_date >= start_date,
                Attendance.attendance_date <= effective_end_date
            ).all()
            att_by_date = {a.attendance_date: a for a in attendance_records}

            valid_emp_ids = [str(employee.employee_id)] if employee.employee_id else []

            # Approved leaves
            emp_leaves = LeaveRequest.query.filter(
                LeaveRequest.employee_id.in_(valid_emp_ids),
                LeaveRequest.status == "Approved",
                LeaveRequest.request_type == "Leave",
                LeaveRequest.from_date <= effective_end_date,
                LeaveRequest.to_date >= start_date
            ).all()

            # Approved WFH
            emp_wfh = ShiftRequest.query.filter(
                ShiftRequest.employee_id.in_(valid_emp_ids),
                ShiftRequest.status == "Approved",
                ShiftRequest.request_type == "WFH",
                ShiftRequest.from_date <= effective_end_date,
                ShiftRequest.to_date >= start_date
            ).all()

            wfh_dates_set = set()
            for w in emp_wfh:
                w_start = max(start_date, w.from_date)
                w_end = min(effective_end_date, w.to_date)
                cur_w = w_start
                while cur_w <= w_end:
                    wfh_dates_set.add(cur_w)
                    cur_w += timedelta(days=1)

            emp_leave_map = {}
            for l in emp_leaves:
                l_start = max(start_date, l.from_date)
                l_end = min(effective_end_date, l.to_date)
                cur_l = l_start
                while cur_l <= l_end:
                    if cur_l not in emp_leave_map:
                        emp_leave_map[cur_l] = []
                    emp_leave_map[cur_l].append(l)
                    cur_l += timedelta(days=1)

            # Metrics counters for summary
            total_present_count = 0
            total_absent_count = 0
            total_late_count = 0
            total_wfh_count = 0
            total_leave_count = 0

            # Iterate through all dates in cycle (starting at col 7)
            for d_idx, d in enumerate(cycle_dates, start=7):
                c = ws_bio.cell(row=bio_row, column=d_idx)
                c.border = thin_border
                c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

                # Check employee active dates
                emp_joined = employee.joining_date if employee.joining_date else None
                if emp_joined and d < emp_joined:
                    c.value = "-\n(Not Joined)"
                    c.font = bio_default_font
                    c.fill = bio_weekoff_fill
                    continue

                if employee.last_working_date and employee.is_active is False:
                    lwd = employee.last_working_date.date() if isinstance(employee.last_working_date, datetime) else employee.last_working_date
                    if d > lwd:
                        c.value = "-\n(Relieved)"
                        c.font = bio_default_font
                        c.fill = bio_weekoff_fill
                        continue

                if d > today_ist:
                    c.value = "-"
                    c.font = bio_default_font
                    continue

                # Check Week Off / Holiday
                is_week_off = (d.weekday() == 6)  # Sunday
                if d.weekday() == 5:  # Saturday
                    saturday_count = (d.day - 1) // 7 + 1
                    if saturday_count in [2, 4]:
                        is_week_off = True

                is_holiday = d in holiday_dict
                holiday_name = holiday_dict.get(d, "Holiday")
                if d in override_dict:
                    o_type, o_name = override_dict[d]
                    if o_type == "Working Day":
                        is_holiday = False
                        is_week_off = False
                    elif o_type == "Holiday":
                        is_holiday = True
                        holiday_name = o_name

                # Check Approved Leave
                if d in emp_leave_map:
                    leave_list = emp_leave_map[d]
                    leave_labels = []
                    for leave_obj in leave_list:
                        l_type = getattr(leave_obj, "leave_type", "Leave") or "Leave"
                        l_dur = getattr(leave_obj, "duration", "") or ""
                        is_h = "half" in l_dur.lower() or (getattr(leave_obj, "total_days", 1.0) is not None and getattr(leave_obj, "total_days", 1.0) <= 0.5)
                        half_suffix = " (Half)" if is_h else ""
                        leave_labels.append(f"{l_type}{half_suffix}")
                    c.value = f"Leave\n[{' + '.join(leave_labels)}]"
                    c.font = bio_leave_font
                    c.fill = bio_leave_fill
                    total_leave_count += 1
                    continue

                is_wfh_day = is_permanent_wfh or (d in wfh_dates_set)

                # Check Attendance record
                att = att_by_date.get(d)
                card_in = att.card_check_in if att else None
                card_out = att.card_check_out if att else None
                card_hours = float(att.card_working_hours or 0.0) if att else 0.0
                if not card_hours and card_in and card_out:
                    card_hours = round((card_out - card_in).total_seconds() / 3600.0, 2)

                if is_week_off or is_holiday:
                    punch_in = card_in if not is_wfh_day else (card_in or (att.check_in if att else None))
                    punch_out = card_out if not is_wfh_day else (card_out or (att.check_out if att else None))
                    hours = card_hours if not is_wfh_day else (card_hours if card_hours > 0 else (float(att.total_hours or 0.0) if att else 0.0))
                    if not hours and punch_in and punch_out:
                        hours = round((punch_out - punch_in).total_seconds() / 3600.0, 2)

                    if punch_in:
                        in_s = punch_in.strftime("%I:%M %p")
                        out_s = punch_out.strftime("%I:%M %p") if punch_out else "No Out"
                        c.value = f"{in_s} - {out_s}\n[ODW / Present - {fmt_clock_hours(hours)}]"
                        c.font = bio_present_font
                        c.fill = bio_holiday_work_fill
                        total_present_count += 1
                    else:
                        label = holiday_name if is_holiday else "Week Off"
                        c.value = f"{'Holiday' if is_holiday else 'Week Off'}\n[{label}]"
                        c.font = bio_default_font
                        c.fill = bio_weekoff_fill
                    continue

                # Normal Working Day (WFH vs Office):
                if is_wfh_day:
                    punch_in = (att.check_in or card_in) if att else None
                    punch_out = (att.check_out or card_out) if att else None
                    wfh_hours = float(att.total_hours or card_hours or 0.0) if att else 0.0
                    if not wfh_hours and punch_in and punch_out:
                        wfh_hours = round((punch_out - punch_in).total_seconds() / 3600.0, 2)

                    if punch_in:
                        in_s = punch_in.strftime("%I:%M %p")
                        out_s = punch_out.strftime("%I:%M %p") if punch_out else "No Out"
                        is_late = (punch_in.time() > dt_time(10, 30))
                        is_short_hours = (wfh_hours < 6.0)

                        if is_short_hours:
                            c.value = f"{in_s} - {out_s}\n[WFH Absent (<6h) - {fmt_clock_hours(wfh_hours)}]"
                            c.font = bio_absent_font
                            c.fill = bio_absent_fill
                            total_absent_count += 1
                        elif is_late:
                            c.value = f"{in_s} - {out_s}\n[WFH Late - {fmt_clock_hours(wfh_hours)}]"
                            c.font = bio_late_font
                            c.fill = bio_late_fill
                            total_late_count += 1
                            total_present_count += 1
                            total_wfh_count += 1
                        else:
                            c.value = f"{in_s} - {out_s}\n[WFH Present - {fmt_clock_hours(wfh_hours)}]"
                            c.font = bio_wfh_font
                            c.fill = bio_wfh_fill
                            total_present_count += 1
                            total_wfh_count += 1
                    else:
                        c.value = "Absent\n[WFH No Punch]"
                        c.font = bio_absent_font
                        c.fill = bio_absent_fill
                        total_absent_count += 1
                else:
                    # Pure Biometric Office Employee
                    if card_in:
                        in_s = card_in.strftime("%I:%M %p")
                        out_s = card_out.strftime("%I:%M %p") if card_out else "No Out"
                        is_late = (card_in.time() > dt_time(10, 30))
                        is_short_hours = (card_hours < 6.0)

                        if is_short_hours:
                            c.value = f"{in_s} - {out_s}\n[Absent (<6h) - {fmt_clock_hours(card_hours)}]"
                            c.font = bio_absent_font
                            c.fill = bio_absent_fill
                            total_absent_count += 1
                        elif is_late:
                            c.value = f"{in_s} - {out_s}\n[Late - {fmt_clock_hours(card_hours)}]"
                            c.font = bio_late_font
                            c.fill = bio_late_fill
                            total_late_count += 1
                            total_present_count += 1
                        else:
                            c.value = f"{in_s} - {out_s}\n[Present - {fmt_clock_hours(card_hours)}]"
                            c.font = bio_present_font
                            c.fill = bio_present_fill
                            total_present_count += 1
                    else:
                        c.value = "Absent\n[No Punch]"
                        c.font = bio_absent_font
                        c.fill = bio_absent_fill
                        total_absent_count += 1

            # Summary values at the end
            sum_start_col = len(base_cols) + len(cycle_dates) + 1
            ws_bio.cell(row=bio_row, column=sum_start_col, value=total_present_count)
            ws_bio.cell(row=bio_row, column=sum_start_col + 1, value=total_absent_count)
            ws_bio.cell(row=bio_row, column=sum_start_col + 2, value=total_late_count)
            ws_bio.cell(row=bio_row, column=sum_start_col + 3, value=total_wfh_count)
            ws_bio.cell(row=bio_row, column=sum_start_col + 4, value=total_leave_count)

            for s_col in range(sum_start_col, sum_start_col + 5):
                sc = ws_bio.cell(row=bio_row, column=s_col)
                sc.border = thin_border
                sc.font = Font(bold=True, size=10, color="0F172A")
                sc.alignment = Alignment(horizontal="center", vertical="center")

            bio_row += 1

        # Set Column Dimensions for Biometric sheet
        ws_bio.column_dimensions["A"].width = 6   # S.No
        ws_bio.column_dimensions["B"].width = 12  # Emp Code
        ws_bio.column_dimensions["C"].width = 22  # Emp Name
        ws_bio.column_dimensions["D"].width = 16  # Department
        ws_bio.column_dimensions["E"].width = 20  # Designation
        ws_bio.column_dimensions["F"].width = 16  # Work Mode

        for d_c_idx in range(7, 7 + len(cycle_dates)):
            ws_bio.column_dimensions[get_column_letter(d_c_idx)].width = 22

        sum_start_col = len(base_cols) + len(cycle_dates) + 1
        for s_c_idx in range(sum_start_col, sum_start_col + 5):
            ws_bio.column_dimensions[get_column_letter(s_c_idx)].width = 14

        # Freeze Panes for easy scrolling across dates
        ws_bio.freeze_panes = "G6"

        # =====================================
        # SAVE FILE
        # =====================================
        output = BytesIO()
        wb.save(output)
        output.seek(0)

        team_file_part = f"_{team_display.replace(' ', '_')}" if team_display else ""
        month_file_part = effective_end_date.strftime('%B_%Y')
        report_download_name = f"Attendance_Report{team_file_part}_{month_file_part}.xlsx"

        return send_file(
            output,
            as_attachment=True,
            download_name=report_download_name,
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        )

    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({
            "success": False,
            "error": str(e),
            "message": str(e)
        }), 500
    

@attendance_bp.route(
    "/credit-monthly-leaves",
    methods=["POST"]
)
def credit_monthly_leaves():

    try:

        current_month = datetime.now().strftime("%B")
        current_year = datetime.now().year

        employees = [e for e in Employee.query.all() if (e.status or "").lower() != "inactive"]

        for employee in employees:

            existing = LeaveLedger.query.filter_by(
                employee_id=employee.employee_id,
                month=current_month,
                year=current_year
            ).first()

            if existing:
                continue

            opening_cl = employee.casual_leave or 0
            opening_sl = employee.sick_leave or 0
            opening_pl = employee.privilege_leave or 0

            credit_cl = 6
            credit_sl = 6
            credit_pl = 15

            closing_cl = opening_cl + credit_cl
            closing_sl = opening_sl + credit_sl
            closing_pl = opening_pl + credit_pl

            employee.casual_leave = closing_cl
            employee.sick_leave = closing_sl
            employee.privilege_leave = closing_pl

            ledger = LeaveLedger(

                employee_id=employee.employee_id,

                month=current_month,
                year=current_year,

                opening_cl=opening_cl,
                opening_sl=opening_sl,
                opening_pl=opening_pl,

                credit_cl=credit_cl,
                credit_sl=credit_sl,
                credit_pl=credit_pl,

                closing_cl=closing_cl,
                closing_sl=closing_sl,
                closing_pl=closing_pl
            )

            db.session.add(ledger)

        db.session.commit()

        return jsonify({
            "success": True,
            "message": "Leave credited successfully"
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500
    
@attendance_bp.route(
    "/export-paysheet",
    methods=["GET"]
)
def export_paysheet():

    try:
        today = date.today()
        # Accept month/year filters from query params (defaults to current month/year)
        month = request.args.get("month", type=int, default=today.month)
        year  = request.args.get("year",  type=int, default=today.year)

        # Determine the payroll period for the requested month
        if month == 1:
            start_date = date(year - 1, 12, 25)
        else:
            start_date = date(year, month - 1, 25)
        end_date = date(year, month, 24)

        wb = Workbook()
        ws = wb.active
        ws.title = "Paysheet"

        header_fill = PatternFill(fill_type="solid", fgColor="D9A066")
        header_font = Font(bold=True)
        thin_border = Border(
            left=Side(style="thin"),
            right=Side(style="thin"),
            top=Side(style="thin"),
            bottom=Side(style="thin")
        )

        import calendar
        month_label = f"{calendar.month_name[month]} {year}"

        ws.merge_cells("A1:BE1")
        ws["A1"] = f"PAYSHEET REPORT - {month_label}"
        ws["A1"].font = Font(bold=True, size=16)
        ws["A1"].alignment = Alignment(horizontal="center")

        headers = [
            "S.No",
            "EMP NO",
            "Gender",
            "PF No",
            "UAN No",
            "ESI No",
            "Employee Name",
            "Department",
            "Designation",
            "Mail ID",
            "DOJ",
            "No Of Days In Month",
            "Days Payable",
            "Basic",
            "HRA",
            "LTA",
            "Other Allowance",
            "Gross Salary",
            "Earned Basic",
            "Earned HRA",
            "Earned LTA",
            "Earned Other Allowance",
            "Earned Actual Gross",
            "Attendance Bonus",
            "ODW",
            "Total",
            "Internet Charges",
            "Gross Earned Salary",
            "Earned PF Wages",
            "PF Ded Employee",
            "PF Ded Employer",
            "VPF",
            "PF & VPF Ded Employee",
            "ESI Ded Employee",
            "ESI Ded Employer",
            "Salary Advance",
            "TDS",
            "LWF",
            "PT",
            "Other Deduction",
            "Total Deduction",
            "Net Transfer",
            "Account No",
            "IFSC Code",
            "Branch Code",
            "PF Wage",
            "PF",
            "EPS Wage",
            "8.33 %",
            "3.67 %",
            "0.50 %",
            "0.50 % Employer",
            "0.01 %",
            "Bonus",
            "Actual Month CTC",
            "Earned Month CTC",
            "Remarks"
        ]

        for col_num, header in enumerate(headers, start=1):
            cell = ws.cell(row=3, column=col_num)
            cell.value = header
            cell.fill = header_fill
            cell.font = header_font
            cell.border = thin_border

        # Fetch all PaymentDetails records for this payroll period
        pay_records = PaymentDetails.query.filter_by(
            payroll_period_start=start_date,
            payroll_period_end=end_date
        ).all()

        # Build a lookup: alphanumeric employee_id -> PaymentDetails record
        pay_lookup = {r.employee_id: r for r in pay_records}

        # Get all active employees
        employees = [e for e in get_all_employees_cached() if (e.status or "").lower() != "inactive"]

        # Sort employees by Employee Code / ID in Ascending Order (e.g., 1043, 1288, 1452...)
        def get_emp_code_ascending_sort_key(e):
            code = getattr(e, "employee_id", None) or getattr(e, "user_id", "") or ""
            import re
            nums = re.findall(r'\d+', str(code))
            if nums:
                try:
                    return (0, int(nums[0]), str(code).lower())
                except ValueError:
                    pass
            try:
                return (0, int(code), str(code).lower())
            except (ValueError, TypeError):
                return (1, 999999, str(code).lower())

        employees = sorted(employees, key=get_emp_code_ascending_sort_key)

        row = 4
        for index, employee in enumerate(employees, start=1):
            rec = pay_lookup.get(employee.employee_id)

            # Use saved payroll record if exists, else fall back to employee defaults
            if rec:
                no_of_days       = rec.no_of_days
                days_payable     = rec.days_payable
                basic            = rec.basic
                hra              = rec.hra
                lta              = rec.lta
                other_allowance  = rec.other_allowance
                gross_salary     = rec.gross_salary
                earned_basic     = rec.earned_basic
                earned_hra       = rec.earned_hra
                earned_lta       = rec.earned_lta
                earned_other     = rec.earned_other_allowance
                earned_actual_gross = rec.earned_actual_gross
                attendance_bonus = rec.attendance_bonus
                odw              = rec.odw
                total            = rec.total
                internet_charges = rec.internet_charges
                gross_earned     = rec.gross_earned_salary
                earned_pf_wages  = rec.earned_pf_wages
                pf_ded_employee  = rec.pf_ded_employee
                pf_ded_employer  = rec.pf  # pf field = employer PF
                vpf              = rec.vpf
                pf_vpf_ded       = rec.pf_vpf_ded_employee
                esi_employee     = rec.esi_ded_employee
                esi_employer     = rec.esi_ded_employer
                salary_advance   = rec.salary_advance
                tds              = rec.tds
                lwf              = rec.lwf
                pt               = rec.pt
                other_deduction  = rec.other_deduction
                total_deduction  = rec.total_deduction
                net_transfer     = rec.net_transfer
                account_number   = rec.account_number or employee.account_number or ""
                ifsc_code        = rec.ifsc_code or employee.ifsc_code or ""
                branch_code      = rec.branch_code or ""
                pf_wage          = rec.pf_wage
                pf               = rec.pf
                eps_wage         = rec.eps_wage
                pf_8_33          = rec.pf_8_33
                pf_3_67          = rec.pf_3_67
                pf_0_50_pf       = rec.pf_0_50_pf_wage
                pf_0_50_eps      = rec.pf_0_50_eps_wage
                pf_0_01          = rec.pf_0_01
                bonus            = rec.bonus
                actual_ctc       = rec.actual_monthly_ctc
                earned_ctc       = rec.earned_monthly_ctc
                remarks          = rec.payment_status
            else:
                # No saved payroll record for this period — show zeroes / blanks
                total_days_cycle = (end_date - start_date).days + 1
                no_of_days       = total_days_cycle
                days_payable     = total_days_cycle
                salary           = employee.salary or 0
                basic            = round(salary * 0.50, 2)
                hra              = round(salary * 0.25, 2)
                lta              = round(salary * 0.05, 2)
                other_allowance  = round(salary * 0.20, 2)
                gross_salary     = salary
                earned_basic = earned_hra = earned_lta = earned_other = 0
                earned_actual_gross = 0
                attendance_bonus = odw = total = 0
                internet_charges = 0
                gross_earned = earned_pf_wages = 0
                pf_ded_employee = pf_ded_employer = vpf = pf_vpf_ded = 0
                esi_employee = esi_employer = 0
                salary_advance = tds = lwf = pt = other_deduction = total_deduction = 0
                net_transfer     = 0
                account_number   = employee.account_number or ""
                ifsc_code        = employee.ifsc_code or ""
                branch_code      = ""
                pf_wage = pf = eps_wage = 0
                pf_8_33 = pf_3_67 = pf_0_50_pf = pf_0_50_eps = pf_0_01 = 0
                bonus            = 0
                actual_ctc = earned_ctc = 0
                remarks          = "Not Processed"

            data = [
                index,
                employee.employee_id,
                employee.gender,
                employee.pf_number,
                employee.uan_number,
                employee.esi_number,
                f"{employee.first_name} {employee.last_name}",
                employee.department,
                employee.designation,
                employee.email,
                employee.joining_date.strftime("%d-%m-%Y") if employee.joining_date else "",
                no_of_days,
                days_payable,
                basic,
                hra,
                lta,
                other_allowance,
                gross_salary,
                earned_basic,
                earned_hra,
                earned_lta,
                earned_other,
                earned_actual_gross,
                attendance_bonus,
                odw,
                total,
                internet_charges,
                gross_earned,
                earned_pf_wages,
                pf_ded_employee,
                pf_ded_employer,
                vpf,
                pf_vpf_ded,
                esi_employee,
                esi_employer,
                salary_advance,
                tds,
                lwf,
                pt,
                other_deduction,
                total_deduction,
                net_transfer,
                account_number,
                ifsc_code,
                branch_code,
                pf_wage,
                pf,
                eps_wage,
                pf_8_33,
                pf_3_67,
                pf_0_50_pf,
                pf_0_50_eps,
                pf_0_01,
                bonus,
                actual_ctc,
                earned_ctc,
                remarks
            ]

            for col_num, value in enumerate(data, start=1):
                cell = ws.cell(row=row, column=col_num, value=value)
                cell.border = thin_border
                if value is not None and value != "":
                    if isinstance(value, (int, float, date, datetime)) or (
                        isinstance(value, str) and (value.isdigit() or value.startswith("EMP"))
                    ):
                        cell.alignment = Alignment(horizontal="center")

            row += 1

        for column_cells in ws.columns:
            try:
                length = max(
                    len(str(cell.value)) if cell.value else 0
                    for cell in column_cells
                )
                ws.column_dimensions[get_column_letter(column_cells[0].column)].width = length + 5
            except:
                pass

        output = BytesIO()
        wb.save(output)
        output.seek(0)

        filename = f"Paysheet_{calendar.month_name[month]}_{year}.xlsx"
        return send_file(
            output,
            as_attachment=True,
            download_name=filename,
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        )

    except Exception as e:

        return jsonify({
            "success": False,
            "message": str(e)
        }), 500


def check_is_non_working_day(check_date):
    try:
        from models.holiday import Holiday, HolidayOverride
        override = HolidayOverride.query.filter_by(date=check_date).first()
        if override:
            if override.override_type == "Working Day":
                return False
            elif override.override_type in ["Holiday", "Weekly Off"]:
                return True

        holiday = Holiday.query.filter_by(date=check_date, is_published=True).first()
        if holiday:
            return True
    except Exception:
        pass

    day_name = check_date.strftime("%A")
    if day_name == "Sunday":
        return True
    elif day_name == "Saturday":
        import calendar
        weeks = calendar.monthcalendar(check_date.year, check_date.month)
        sat_count = 0
        for week in weeks:
            sat = week[5]
            if sat != 0:
                sat_count += 1
                if sat == check_date.day:
                    break
        if sat_count in [2, 4]:
            return True
        return False

    return False


def get_last_working_day(ref_date=None):
    if ref_date is None:
        ref_date = date.today() - timedelta(days=1)

    target_date = ref_date
    max_steps = 14
    steps = 0
    while check_is_non_working_day(target_date) and steps < max_steps:
        target_date -= timedelta(days=1)
        steps += 1
    return target_date


@attendance_bp.route(
    "/approve/<int:employee_id>",
    methods=["PUT"]
)
def approve_attendance(employee_id):
    try:
        target_date_str = request.args.get("date")
        if target_date_str:
            target_date = datetime.strptime(target_date_str, "%Y-%m-%d").date()
        else:
            target_date = date.today() - timedelta(days=1)

        from models.employee import Employee
        emp = Employee.query.get(employee_id) or Employee.query.filter_by(user_id=employee_id).first() or Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            return jsonify({"success": False, "error": "Employee not found"}), 404
        target_user_id = emp.user_id

        add_minutes = 0
        try:
            if request.args.get("add_minutes") is not None:
                add_minutes = int(request.args.get("add_minutes") or 0)
            else:
                body = request.get_json(silent=True, force=True) or {}
                if isinstance(body, dict) and body.get("add_minutes") is not None:
                    add_minutes = int(body.get("add_minutes") or 0)
        except Exception as pe:
            print("Error parsing add_minutes in approve_attendance:", pe)
            add_minutes = 0

        add_minutes = max(0, min(59, add_minutes))

        attendance = Attendance.query.filter_by(
            user_id=target_user_id,
            attendance_date=target_date
        ).first()

        if not attendance:
            # No attendance row — check if employee has approved or pending leave for this day
            from models.leave import LeaveRequest
            from sqlalchemy import or_ as sql_or
            leave = LeaveRequest.query.filter(
                LeaveRequest.employee_id == emp.employee_id,
                LeaveRequest.from_date <= target_date,
                LeaveRequest.to_date >= target_date
            ).filter(LeaveRequest.status.in_(["Pending", "Approved"])).first()

            if leave:
                # Confirm leave, create Leave attendance row
                attendance = Attendance(
                    user_id=target_user_id,
                    attendance_date=target_date,
                    status="Leave",
                    leave_type=leave.leave_type or "Leave",
                    manager_status="Approved",
                    check_in=None,
                    check_out=None,
                    total_hours=0.0
                )
                db.session.add(attendance)
                if leave.status == "Pending":
                    leave.status = "Approved"
                    leave.approved_by = emp.reporting_manager or "Manager"
                    leave.approved_at = datetime.now()
            else:
                # ABSENT employee who submitted regularization or leave via employee portal
                # This path should not normally be reached — employee must submit first.
                # Fallback: create a basic Absent/LOP record
                attendance = Attendance(
                    user_id=target_user_id,
                    attendance_date=target_date,
                    status="Absent",
                    manager_status="Approved",
                    is_lop=True,
                    check_in=None,
                    check_out=None,
                    total_hours=0.0
                )
                db.session.add(attendance)

        else:
            # Attendance row exists
            attendance.manager_status = "Approved"

            if getattr(attendance, 'is_regularization', False):
                # Employee submitted regularization times — apply them now
                if attendance.regularization_check_in:
                    attendance.check_in = attendance.regularization_check_in
                if attendance.regularization_check_out:
                    attendance.check_out = attendance.regularization_check_out

                if attendance.check_in and attendance.check_out:
                    diff_seconds = (attendance.check_out - attendance.check_in).total_seconds()
                    break_mins = (attendance.total_break_minutes or 0) or ((attendance.lunch_minutes or 0) + (attendance.tea_minutes or 0))
                    gap_mins = getattr(attendance, 'total_gap_minutes', 0) or 0
                    paused_mins = getattr(attendance, 'paused_minutes', 0) or 0
                    net_seconds = max(0, diff_seconds - (break_mins + gap_mins + paused_mins) * 60)
                    base_hours = net_seconds / 3600.0
                else:
                    base_hours = attendance.regularization_total_hours or 0.0

                attendance.added_minutes = add_minutes
                attendance.total_hours = round(base_hours, 2)
                attendance.is_regularization = False
                attendance.manager_status = "Approved"
                
                calculate_attendance_status(attendance)
            elif add_minutes > 0:
                attendance.added_minutes = add_minutes
                attendance.total_hours = round(attendance.total_hours or 0.0, 2)
                attendance.manager_status = "Approved"
                calculate_attendance_status(attendance)
                
                # Keep regularization fields populated for history retrieval
            elif attendance.status in ("Leave", "Absent"):
                # Leave confirmation — find the pending LeaveRequest and approve it
                from models.leave import LeaveRequest
                from sqlalchemy import or_ as sql_or
                leave_req = LeaveRequest.query.filter(
                    LeaveRequest.employee_id == emp.employee_id,
                    LeaveRequest.from_date <= target_date,
                    LeaveRequest.to_date >= target_date,
                    LeaveRequest.status == "Pending"
                ).first()
                if leave_req:
                    attendance.status = "Leave"
                    attendance.leave_type = leave_req.leave_type
                    leave_req.status = "Approved"
                    leave_req.approved_by = emp.reporting_manager or "Manager"
                    leave_req.approved_at = datetime.now()
                elif getattr(attendance, "is_lop", False):
                    existing_approved_lop = LeaveRequest.query.filter(
                        LeaveRequest.employee_id == emp.employee_id,
                        LeaveRequest.from_date <= target_date,
                        LeaveRequest.to_date >= target_date,
                        LeaveRequest.status == "Approved"
                    ).first()
                    if not existing_approved_lop:
                        now_dt = datetime.now()
                        lop_leave = LeaveRequest(
                            employee_id=emp.employee_id,
                            employee_name=f"{emp.first_name} {emp.last_name}".strip(),
                            request_type="Leave",
                            leave_type="Loss of Pay",
                            from_date=target_date,
                            to_date=target_date,
                            total_days=1.0,
                            status="Approved",
                            reason="Accepted Loss of Pay (LOP) for this absent day.",
                            reporting_manager=emp.reporting_manager,
                            approved_by=emp.reporting_manager or "Manager",
                            created_at=now_dt,
                            approved_at=now_dt
                        )
                        db.session.add(lop_leave)
                    attendance.status = "Leave"
                    attendance.leave_type = "Loss of Pay"
            else:
                # Normal present/half-day record — recalculate using the full engine
                # so that approved permissions are included in the status calculation.
                if attendance.check_in and attendance.check_out:
                    total_seconds = (attendance.check_out - attendance.check_in).total_seconds()
                    break_minutes = attendance.total_break_minutes or 0
                    if not break_minutes:
                        break_minutes = (attendance.lunch_minutes or 0) + (attendance.tea_minutes or 0)
                    gap_minutes = attendance.total_gap_minutes or 0
                    paused_minutes = attendance.paused_minutes or 0
                    total_seconds -= (break_minutes + gap_minutes + paused_minutes) * 60
                    hours_decimal = max(total_seconds, 0) / 3600
                    attendance.total_hours = int(hours_decimal * 100) / 100

                # Use the full engine which includes permission hours, grace period etc.
                calculate_attendance_status(attendance)

        db.session.commit()

        # Emit real-time update
        try:
            from extensions import socketio
            if emp:
                payload = {
                    "id": emp.id,
                    "user_id": emp.user_id,
                    "date": attendance.attendance_date.strftime("%Y-%m-%d"),
                    "attendance_status": attendance.status or "Present",
                    "check_in": attendance.check_in.strftime("%I:%M %p") if (attendance and attendance.check_in) else None,
                    "check_out": attendance.check_out.strftime("%I:%M %p") if (attendance and attendance.check_out) else None,
                    "working_hours": attendance.total_hours or 0.0,
                    "lunch_minutes": attendance.lunch_minutes or 0,
                    "tea_minutes": attendance.tea_minutes or 0,
                    "shift": emp.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Approved",
                    "checked_in": (attendance and attendance.check_in is not None and attendance.check_out is None),
                    "lunch_break": attendance.lunch_break or False,
                    "tea_break": attendance.tea_break or False
                }
                socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit approve socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Attendance Approved"
        })

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


# ─────────────────────────────────────────────────────────────────────────────
# Employee Resolution Endpoints (called from Employee Dashboard)
# ─────────────────────────────────────────────────────────────────────────────

@attendance_bp.route(
    "/submit-regularization/<int:employee_id>",
    methods=["PUT"]
)
def submit_regularization(employee_id):
    """Employee submits check-in/check-out times for an absent day (regularization request)."""
    try:
        data = request.get_json(silent=True) or {}
        target_date_str = data.get("date") or request.args.get("date")
        check_in_str = data.get("check_in")   # e.g. "09:15"
        check_out_str = data.get("check_out") # e.g. "18:30"
        reason = (data.get("reason") or "").strip()

        if not target_date_str or not check_in_str or not check_out_str:
            return jsonify({"success": False, "error": "date, check_in, and check_out are required"}), 400

        target_date = datetime.strptime(target_date_str, "%Y-%m-%d").date()

        from models.employee import Employee
        emp = Employee.query.get(employee_id)
        if not emp:
            emp = Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            emp = Employee.query.filter_by(user_id=employee_id).first()
        if not emp:
            return jsonify({"success": False, "error": "Employee not found"}), 404

        # Parse check_in / check_out as full datetime on that date
        check_in_dt = datetime.combine(target_date, datetime.strptime(check_in_str, "%H:%M").time())
        check_out_dt = datetime.combine(target_date, datetime.strptime(check_out_str, "%H:%M").time())

        target_user_id = emp.user_id if (emp and emp.user_id) else employee_id

        attendance = Attendance.query.filter_by(
            user_id=target_user_id,
            attendance_date=target_date
        ).first()

        # Block re-submission if a regularization is already Pending or Approved
        if attendance and attendance.is_regularization:
            if attendance.manager_status in ("Clarification Provided", "Approved"):
                status_label = "pending approval" if attendance.manager_status == "Clarification Provided" else "already approved"
                return jsonify({
                    "success": False,
                    "error": f"A time adjustment request for {target_date} is {status_label}. You cannot re-submit until the manager rejects it."
                }), 400

        msg_entry = {
            "id": f"msg_{int(datetime.now().timestamp())}",
            "sender_role": "employee",
            "sender_name": f"{emp.first_name} {emp.last_name}",
            "comment": f"Regularization request: {check_in_str} – {check_out_str}. {reason}",
            "timestamp": datetime.now().isoformat()
        }

        # Calculate hours decimal based on check-in and check-out (minus breaks if any)
        total_seconds = (check_out_dt - check_in_dt).total_seconds()
        break_mins = 0
        if attendance:
            break_mins = attendance.total_break_minutes or 0
            if not break_mins:
                break_mins = (attendance.lunch_minutes or 0) + (attendance.tea_minutes or 0)
        total_seconds -= break_mins * 60
        hours_decimal = max(total_seconds, 0) / 3600
        calculated_total_hours = int(hours_decimal * 100) / 100

        if not attendance:
            attendance = Attendance(
                user_id=target_user_id,
                attendance_date=target_date,
                status="Absent",
                manager_status="Clarification Provided",
                is_regularization=True,
                regularization_reason=reason,
                regularization_submitted_at=datetime.now(),
                regularization_check_in=check_in_dt,
                regularization_check_out=check_out_dt,
                regularization_total_hours=calculated_total_hours,
                check_in=None,
                check_out=None,
                total_hours=0.0,
                clarification_history=[msg_entry]
            )
            db.session.add(attendance)
        else:
            attendance.manager_status = "Clarification Provided"
            attendance.is_regularization = True
            attendance.regularization_reason = reason
            attendance.regularization_submitted_at = datetime.now()
            attendance.regularization_check_in = check_in_dt
            attendance.regularization_check_out = check_out_dt
            attendance.regularization_total_hours = calculated_total_hours
            history = list(attendance.clarification_history or [])
            history.append(msg_entry)
            attendance.clarification_history = history

        flag_modified(attendance, "clarification_history")
        flag_modified(attendance, "manager_status")
        flag_modified(attendance, "is_regularization")

        db.session.commit()

        try:
            from extensions import socketio
            socketio.emit("attendance_update", {"user_id": target_user_id, "manager_status": "Clarification Provided", "date": attendance.attendance_date.strftime("%Y-%m-%d")})
        except Exception as socket_err:
            print("Failed to emit regularization socket:", str(socket_err))

        return jsonify({"success": True, "message": "Regularization submitted. Awaiting manager approval."})

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@attendance_bp.route(
    "/pending-regularizations/<int:manager_user_id>",
    methods=["GET"]
)
def get_pending_regularizations(manager_user_id):
    try:
        from models.employee import Employee
        from models.attendance import Attendance
        from models.user import User

        # Find manager employee record
        manager = Employee.query.filter_by(user_id=manager_user_id).first()
        
        # Check if the manager is Admin
        user = User.query.get(manager_user_id)
        is_admin = False
        if user:
            role_name = (user.role.name or "").lower() if user.role else ""
            access_level = (user.access_level or "").lower()
            if "admin" in role_name or "admin" in access_level or "hr" in access_level:
                is_admin = True

        from routes.employees import get_all_employees_cached
        all_employees = [e for e in get_all_employees_cached() if e.is_active != False]

        if is_admin:
            reporting_employees = all_employees
        else:
            if not manager:
                return jsonify([])
            manager_full_name = f"{manager.first_name} {manager.last_name}".strip()
            from routes.employees import get_all_reporting_employees_recursive
            reporting_employees = get_all_reporting_employees_recursive(manager_full_name, all_employees)

        reporting_user_ids = set()
        for e in reporting_employees:
            if e.user_id:
                reporting_user_ids.add(e.user_id)

        if not reporting_user_ids:
            return jsonify([])

        from sqlalchemy import cast, String, or_ as sql_or

        # Query Attendance table for pending regularizations or clarification provided records
        pending_records = Attendance.query.filter(
            sql_or(
                Attendance.user_id.in_(list(reporting_user_ids)),
                cast(Attendance.user_id, String).in_([str(i) for i in reporting_user_ids if i is not None])
            ),
            Attendance.is_regularization == True
        ).order_by(Attendance.attendance_date.desc()).all()

        results = []
        # Build lookup for employee details
        emp_lookup = {}
        for e in reporting_employees:
            if e.user_id:
                emp_lookup[e.user_id] = e
                emp_lookup[str(e.user_id)] = e

        for record in pending_records:
            emp = emp_lookup.get(record.user_id) or emp_lookup.get(str(record.user_id))
            emp_name = f"{emp.first_name} {emp.last_name}".strip() if emp else "Employee"
            emp_code = emp.employee_id if emp else "-"
            
            results.append({
                "id": record.id,
                "employee_id": emp.id if emp else record.user_id,
                "employee_code": emp_code,
                "employee_name": emp_name,
                "date": record.attendance_date.strftime("%Y-%m-%d"),
                "attendance_date_formatted": record.attendance_date.strftime("%d %b %Y"),
                "check_in": record.regularization_check_in.strftime("%I:%M %p") if record.regularization_check_in else "-",
                "check_out": record.regularization_check_out.strftime("%I:%M %p") if record.regularization_check_out else "-",
                "lunch_minutes": record.lunch_minutes or 0,
                "tea_minutes": record.tea_minutes or 0,
                "added_minutes": getattr(record, "added_minutes", 0) or 0,
                "total_hours": record.total_hours or 0.0,
                "reason": record.regularization_reason or "",
                "status": record.status or "Absent",
                "used_weekly_grace": getattr(record, "used_weekly_grace", False),
                "manager_status": record.manager_status
            })

        return jsonify(results)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500



@attendance_bp.route(
    "/apply-leave/<int:employee_id>",
    methods=["PUT"]
)
def apply_leave_for_absent_day(employee_id):
    """Employee applies leave for an absent day flagged by manager as Need Clarification."""
    try:
        data = request.get_json(silent=True) or {}
        target_date_str = data.get("date") or request.args.get("date")
        leave_type = (data.get("leave_type") or "Casual Leave").strip()

        if not target_date_str:
            return jsonify({"success": False, "error": "date is required"}), 400

        target_date = datetime.strptime(target_date_str, "%Y-%m-%d").date()

        from models.employee import Employee
        emp = Employee.query.get(employee_id)
        if not emp:
            emp = Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            emp = Employee.query.filter_by(user_id=employee_id).first()
        if not emp:
            return jsonify({"success": False, "error": "Employee not found"}), 404

        target_user_id = emp.user_id if (emp and emp.user_id) else employee_id

        # Deduct leave balance from employee_leave_balances table
        from models.leave import EmployeeLeaveBalance
        from sqlalchemy import func

        balance = EmployeeLeaveBalance.query.filter(
            EmployeeLeaveBalance.employee_id == emp.id,
            func.lower(EmployeeLeaveBalance.leave_type) == leave_type.lower()
        ).first()

        if not balance or balance.available < 1:
            return jsonify({"success": False, "error": f"Insufficient {leave_type} balance. Please choose LOP instead."}), 400

        balance.available -= 1

        reason = (data.get("reason") or "").strip()
        msg_entry = {
            "id": f"msg_{int(datetime.now().timestamp())}",
            "sender_role": "employee",
            "sender_name": f"{emp.first_name} {emp.last_name}",
            "comment": f"Applied {leave_type} for this absent day. Reason: {reason}",
            "timestamp": datetime.now().isoformat()
        }

        # Create corresponding LeaveRequest row so it appears in leave history
        from models.leave import LeaveRequest
        leave_req = LeaveRequest(
            employee_id=emp.employee_id,
            employee_name=f"{emp.first_name} {emp.last_name}",
            request_type="Leave",
            leave_type=leave_type,
            reporting_manager=emp.reporting_manager,
            reason=reason or f"Applied {leave_type} via clarification reply.",
            from_date=target_date,
            to_date=target_date,
            total_days=1,
            status="Pending"
        )
        db.session.add(leave_req)

        attendance = Attendance.query.filter_by(
            user_id=target_user_id,
            attendance_date=target_date
        ).first()

        if not attendance:
            attendance = Attendance(
                user_id=target_user_id,
                attendance_date=target_date,
                status="Leave",
                leave_type=leave_type,
                manager_status="Clarification Provided",
                check_in=None,
                check_out=None,
                total_hours=0.0,
                clarification_history=[msg_entry]
            )
            db.session.add(attendance)
        else:
            attendance.status = "Leave"
            attendance.leave_type = leave_type
            attendance.manager_status = "Clarification Provided"
            attendance.check_in = None
            attendance.check_out = None
            attendance.total_hours = 0.0
            history = list(attendance.clarification_history or [])
            history.append(msg_entry)
            attendance.clarification_history = history

        flag_modified(attendance, "clarification_history")
        flag_modified(attendance, "manager_status")
        flag_modified(attendance, "leave_type")

        db.session.commit()

        try:
            from extensions import socketio
            socketio.emit("attendance_update", {"user_id": target_user_id, "manager_status": "Clarification Provided", "date": attendance.attendance_date.strftime("%Y-%m-%d")})
        except Exception as socket_err:
            print("Failed to emit leave socket:", str(socket_err))

        return jsonify({"success": True, "message": f"{leave_type} applied. Awaiting manager approval."})

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@attendance_bp.route(
    "/accept-lop/<int:employee_id>",
    methods=["PUT"]
)
def accept_lop(employee_id):
    """Employee accepts Loss of Pay for an absent day."""
    try:
        data = request.get_json(silent=True) or {}
        target_date_str = data.get("date") or request.args.get("date")

        if not target_date_str:
            return jsonify({"success": False, "error": "date is required"}), 400

        target_date = datetime.strptime(target_date_str, "%Y-%m-%d").date()

        from models.employee import Employee
        emp = Employee.query.get(employee_id) or Employee.query.filter_by(user_id=employee_id).first() or Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            return jsonify({"success": False, "error": "Employee not found"}), 404

        target_user_id = emp.user_id if (emp and emp.user_id) else employee_id

        msg_entry = {
            "id": f"msg_{int(datetime.now().timestamp())}",
            "sender_role": "employee",
            "sender_name": f"{emp.first_name} {emp.last_name}",
            "comment": "Accepted Loss of Pay (LOP) for this absent day.",
            "timestamp": datetime.now().isoformat()
        }

        attendance = Attendance.query.filter_by(
            user_id=target_user_id,
            attendance_date=target_date
        ).first()

        if not attendance:
            attendance = Attendance(
                user_id=target_user_id,
                attendance_date=target_date,
                status="Absent",
                manager_status="Clarification Provided",
                is_lop=True,
                check_in=None,
                check_out=None,
                total_hours=0.0,
                clarification_history=[msg_entry]
            )
            db.session.add(attendance)
        else:
            attendance.status = "Absent"
            attendance.manager_status = "Clarification Provided"
            attendance.is_lop = True
            attendance.check_in = None
            attendance.check_out = None
            history = list(attendance.clarification_history or [])
            history.append(msg_entry)
            attendance.clarification_history = history
            flag_modified(attendance, "clarification_history")
            flag_modified(attendance, "manager_status")
            flag_modified(attendance, "is_lop")

        # Also ensure a corresponding Loss of Pay LeaveRequest exists in leave_requests
        from models.leave import LeaveRequest
        existing_lop_leave = LeaveRequest.query.filter(
            LeaveRequest.employee_id == emp.employee_id,
            LeaveRequest.from_date <= target_date,
            LeaveRequest.to_date >= target_date,
            LeaveRequest.status.in_(["Pending", "Approved"])
        ).first()
        if not existing_lop_leave:
            lop_leave = LeaveRequest(
                employee_id=emp.employee_id,
                employee_name=f"{emp.first_name} {emp.last_name}".strip(),
                request_type="Leave",
                leave_type="Loss of Pay",
                from_date=target_date,
                to_date=target_date,
                total_days=1.0,
                status="Pending",
                reason="Accepted Loss of Pay (LOP) for this absent day.",
                reporting_manager=emp.reporting_manager,
                created_at=datetime.utcnow()
            )
            db.session.add(lop_leave)

        db.session.commit()

        try:
            from extensions import socketio
            socketio.emit("attendance_update", {"user_id": target_user_id, "manager_status": "Clarification Provided", "date": attendance.attendance_date.strftime("%Y-%m-%d")})
        except Exception as socket_err:
            print("Failed to emit LOP socket:", str(socket_err))

        return jsonify({"success": True, "message": "LOP accepted. Awaiting manager approval."})

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500




@attendance_bp.route(
    "/reject/<int:employee_id>",
    methods=["PUT"]
)
@attendance_bp.route(
    "/need-clarification/<int:employee_id>",
    methods=["PUT"]
)
def reject_attendance(employee_id):

    try:

        is_clarification = "need-clarification" in request.url.path
        target_status = "Need Clarification" if is_clarification else "Rejected"
        
        target_date_str = request.args.get("date")
        data = request.get_json(silent=True) or {}
        reason = data.get("reason") or request.args.get("reason") or ""
        
        if target_date_str:
            target_date = datetime.strptime(target_date_str, "%Y-%m-%d").date()
        else:
            target_date = get_last_working_day()

        from models.employee import Employee
        emp = Employee.query.get(employee_id) or Employee.query.filter_by(user_id=employee_id).first() or Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            return jsonify({"success": False, "error": "Employee not found"}), 404
        target_user_id = emp.user_id

        attendances = Attendance.query.filter_by(
            user_id=target_user_id,
            attendance_date=target_date
        ).all()

        msg_entry = {
            "id": f"msg_{int(datetime.now().timestamp())}",
            "sender_role": "manager",
            "sender_name": "Manager",
            "comment": reason,
            "timestamp": datetime.now().isoformat()
        }

        if not attendances:
            attendance = Attendance(
                user_id=target_user_id,
                attendance_date=target_date,
                status="Absent",
                manager_status=target_status,
                is_regularization=False,
                clarification_history=[msg_entry],
                check_in=None,
                check_out=None,
                total_hours=0.0
            )
            # Check if this day is a non-working day
            if check_is_non_working_day(target_date):
                is_weekend = target_date.weekday() in (5, 6)
                attendance.status = "Weekly Off" if is_weekend else "Holiday"
            db.session.add(attendance)
        else:
            for att in attendances:
                if not is_clarification:
                    # Recalculate hours based on card check-in/out if present
                    if att.check_in and att.check_out:
                        total_seconds = (att.check_out - att.check_in).total_seconds()
                        break_minutes = att.total_break_minutes or 0
                        if not break_minutes:
                            break_minutes = (att.lunch_minutes or 0) + (att.tea_minutes or 0)
                        gap_minutes = att.total_gap_minutes or 0
                        total_seconds -= (break_minutes + gap_minutes) * 60
                        hours_decimal = max(total_seconds, 0) / 3600
                        att.total_hours = int(hours_decimal * 100) / 100
                        att.status = "Present"
                    else:
                        att.total_hours = 0.0
                        if check_is_non_working_day(target_date):
                            is_weekend = target_date.weekday() in (5, 6)
                            att.status = "Weekly Off" if is_weekend else "Holiday"
                        else:
                            att.status = "Absent"

                att.manager_status = target_status
                # Keep regularization fields populated for history retrieval
                history = list(att.clarification_history or [])
                history.append(msg_entry)
                att.clarification_history = history
            attendance = attendances[0]

        db.session.commit()

        # Emit attendance_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            if emp:
                payload = {
                    "id": emp.id,
                    "user_id": emp.user_id,
                    "date": attendance.attendance_date.strftime("%Y-%m-%d"),
                    "attendance_status": attendance.status or "Absent",
                    "check_in": attendance.check_in.strftime("%I:%M %p") if (attendance and attendance.check_in) else None,
                    "check_out": attendance.check_out.strftime("%I:%M %p") if (attendance and attendance.check_out) else None,
                    "working_hours": attendance.total_hours or 0.0,
                    "lunch_minutes": attendance.lunch_minutes or 0,
                    "tea_minutes": attendance.tea_minutes or 0,
                    "shift": emp.shift_timing or "General Shift",
                    "manager_status": target_status,
                    "reason": reason,
                    "clarification_history": attendance.clarification_history or [],
                    "checked_in": (attendance and attendance.check_in is not None and attendance.check_out is None),
                    "lunch_break": attendance.lunch_break or False,
                    "tea_break": attendance.tea_break or False
                }
                socketio.emit("attendance_update", payload)
        except Exception as socket_err:
            print("Failed to emit socket:", str(socket_err))

        msg = "Need Clarification request sent successfully" if is_clarification else "Regularization request rejected successfully"
        return jsonify({
            "success": True,
            "message": msg,
            "reason": reason
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@attendance_bp.route(
    "/reply-clarification/<int:employee_id>",
    methods=["PUT"]
)
def reply_clarification(employee_id):
    try:
        data = request.get_json(silent=True) or {}
        reply_text = (data.get("reply") or "").strip()
        target_date_str = data.get("date") or request.args.get("date")

        if target_date_str:
            target_date = datetime.strptime(target_date_str, "%Y-%m-%d").date()
        else:
            target_date = get_last_working_day()

        from models.employee import Employee
        emp = Employee.query.get(employee_id) or Employee.query.filter_by(user_id=employee_id).first() or Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            return jsonify({"success": False, "error": "Employee not found"}), 404

        target_user_id = emp.user_id if (emp and emp.user_id) else employee_id

        attendances = Attendance.query.filter_by(
            user_id=target_user_id,
            attendance_date=target_date
        ).all()

        if not attendances:
            # If no attendance record exists for an absent day query, create the record
            att = Attendance(
                user_id=target_user_id,
                attendance_date=target_date,
                status="Absent",
                manager_status="Clarification Provided",
                clarification_history=[]
            )
            db.session.add(att)
            attendances = [att]

        msg_entry = {
            "id": f"msg_{int(datetime.now().timestamp())}",
            "sender_role": "employee",
            "sender_name": f"{emp.first_name} {emp.last_name}".strip(),
            "comment": reply_text,
            "timestamp": datetime.now().isoformat()
        }

        from sqlalchemy.orm.attributes import flag_modified

        for att in attendances:
            att.manager_status = "Clarification Provided"
            history = list(att.clarification_history or [])
            history.append(msg_entry)
            att.clarification_history = history
            flag_modified(att, "clarification_history")
            flag_modified(att, "manager_status")

        db.session.commit()

        try:
            from extensions import socketio
            socketio.emit("attendance_update", {"user_id": emp.user_id, "manager_status": "Clarification Provided", "date": att.attendance_date.strftime("%Y-%m-%d")})
        except Exception as socket_err:
            print("Failed to emit reply socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Clarification reply submitted successfully"
        })

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@attendance_bp.route(
    "/pending-clarifications/<int:user_id>",
    methods=["GET"]
)
def get_pending_clarifications(user_id):
    try:
        from models.attendance import Attendance
        
        # Clean up any remaining 'Need Clarification' records in the database
        # by converting them to 'Rejected' and reverting the times
        need_clarif_records = Attendance.query.filter_by(
            user_id=user_id,
            manager_status="Need Clarification"
        ).order_by(Attendance.attendance_date.desc()).all()
        
        result = []
        for rec in need_clarif_records:
            check_in_time = (
                rec.check_in.strftime("%I:%M %p")
                if rec.check_in else "-"
            )
            check_out_time = (
                rec.check_out.strftime("%I:%M %p")
                if rec.check_out else "-"
            )
            card_check_in_time = (
                rec.card_check_in.strftime("%I:%M %p")
                if rec.card_check_in else "-"
            )
            card_check_out_time = (
                rec.card_check_out.strftime("%I:%M %p")
                if rec.card_check_out else "-"
            )
            break_str = f"{rec.total_break_minutes} min" if rec.total_break_minutes else "0 min"

            result.append({
                "attendance_date": rec.attendance_date.strftime("%Y-%m-%d"),
                "check_in": check_in_time,
                "check_out": check_out_time,
                "card_check_in": card_check_in_time,
                "card_check_out": card_check_out_time,
                "total_hours": rec.total_hours,
                "card_working_hours": rec.card_working_hours,
                "break_str": break_str,
                "total_break_minutes": rec.total_break_minutes or 0,
                "status": rec.status,
                "used_weekly_grace": getattr(rec, "used_weekly_grace", False),
                "clarification_history": rec.clarification_history or []
            })

        return jsonify(result)

    except Exception as e:
        return jsonify({"error": str(e)}), 500


@attendance_bp.route(
    "/approve-all",
    methods=["PUT"]
)
def approve_all_attendance():

    try:
        manager_id = request.args.get("manager_id")
        target_date_str = request.args.get("date")
        if target_date_str:
            yesterday = datetime.strptime(target_date_str, "%Y-%m-%d").date()
        else:
            yesterday = get_last_working_day()

        if manager_id:
            from models.employee import Employee
            from routes.employees import is_manager_match
            manager = Employee.query.filter_by(user_id=int(manager_id)).first()
            if manager:
                manager_name = f"{manager.first_name} {manager.last_name}".strip()
                reporting_employees = [e for e in get_all_employees_cached() if (e.status or "").lower() != "inactive"]
                for employee in reporting_employees:
                    if not employee.reporting_manager:
                        continue
                    if is_manager_match(employee.reporting_manager, manager_name):
                        attendances = Attendance.query.filter_by(
                            user_id=employee.user_id,
                            attendance_date=yesterday
                        ).all()
                        if not attendances:
                            attendance = Attendance(
                                user_id=employee.user_id,
                                attendance_date=yesterday,
                                status="Absent",
                                manager_status="Approved",
                                check_in=None,
                                check_out=None,
                                total_hours=0.0
                            )
                            db.session.add(attendance)
                        else:
                            for att in attendances:
                                if att.manager_status != "Need Clarification":
                                    att.manager_status = "Approved"
        else:
            attendances = Attendance.query.filter_by(
                attendance_date=yesterday
            ).all()
            for attendance in attendances:
                if attendance.manager_status != "Need Clarification":
                    attendance.manager_status = "Approved"

        db.session.commit()

        # Emit attendance_approved_all socket event for real-time dashboard updates
        try:
            from extensions import socketio
            socketio.emit("attendance_approved_all", {"status": "Approved"})
        except Exception as socket_err:
            print("Failed to emit approve-all socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "All attendance approved"
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@attendance_bp.route(
    "/reject-all",
    methods=["PUT"]
)
def reject_all_attendance():

    try:
        manager_id = request.args.get("manager_id")
        target_date_str = request.args.get("date")
        data = request.get_json(silent=True) or {}
        reason = data.get("reason") or request.args.get("reason") or ""

        if target_date_str:
            yesterday = datetime.strptime(target_date_str, "%Y-%m-%d").date()
        else:
            yesterday = get_last_working_day()

        if manager_id:
            from models.employee import Employee
            from routes.employees import is_manager_match
            manager = Employee.query.filter_by(user_id=int(manager_id)).first()
            if manager:
                manager_name = f"{manager.first_name} {manager.last_name}".strip()
                reporting_employees = [e for e in get_all_employees_cached() if (e.status or "").lower() != "inactive"]
                for employee in reporting_employees:
                    if not employee.reporting_manager:
                        continue
                    if is_manager_match(employee.reporting_manager, manager_name):
                        attendance = Attendance.query.filter_by(
                            user_id=employee.user_id,
                            attendance_date=yesterday
                        ).first()
                        if not attendance:
                            attendance = Attendance(
                                user_id=employee.user_id,
                                attendance_date=yesterday,
                                status="Absent",
                                manager_status="Rejected",
                                rejection_reason=reason,
                                check_in=None,
                                check_out=None,
                                total_hours=0.0
                            )
                            db.session.add(attendance)
                        else:
                            attendance.manager_status = "Rejected"
                            attendance.rejection_reason = reason
        else:
            attendances = Attendance.query.filter_by(
                attendance_date=yesterday
            ).all()
            for attendance in attendances:
                attendance.manager_status = "Rejected"
                attendance.rejection_reason = reason

        db.session.commit()

        try:
            from extensions import socketio
            socketio.emit("attendance_approved_all", {"status": "Rejected", "reason": reason})
        except Exception as socket_err:
            print("Failed to emit reject-all socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "All attendance rejected",
            "reason": reason
        })

    except Exception as e:

        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@attendance_bp.route("/upload-excel", methods=["POST"])
def upload_attendance_excel():
    try:
        import xlrd
        from datetime import time
        
        if "file" not in request.files:
            return jsonify({"success": False, "error": "No file uploaded"}), 400
            
        file = request.files["file"]
        if not file or not file.filename.endswith((".xls", ".xlsx")):
            return jsonify({"success": False, "error": "Invalid file format. Please upload an .xls or .xlsx file"}), 400

        # Read Excel content directly in memory
        file_contents = file.read()
        
        # Check if legacy XLS
        if file.filename.endswith(".xls"):
            workbook = xlrd.open_workbook(file_contents=file_contents)
            sheet = workbook.sheet_by_index(0)
            
            # Read Attendance Date from Row index 6, Column index 4
            att_date_raw = sheet.cell_value(6, 4)
            if not att_date_raw:
                return jsonify({"success": False, "error": "Could not locate report date in Excel sheet"}), 400
                
            att_date_str = str(att_date_raw).strip()
            try:
                parsed_date = datetime.strptime(att_date_str, "%d-%b-%Y").date()
            except Exception as de:
                return jsonify({"success": False, "error": f"Failed to parse report date '{att_date_str}': {str(de)}"}), 400

            print("Standardized Excel Upload Date:", parsed_date)
            
            # Loop starting from Row index 10 (11th row)
            r = 10
            processed_count = 0
            batch_attendance = {}
            
            while r < sheet.nrows:
                sno_val = sheet.cell_value(r, 1) # Column 2
                e_code_val = sheet.cell_value(r, 2) # Column 3
                
                # Stop if both columns are empty
                if not sno_val and not e_code_val:
                    break
                    
                # Convert E. Code to string
                if isinstance(e_code_val, float):
                    e_code = str(int(e_code_val))
                else:
                    e_code = str(e_code_val).strip()
                    
                sno_str = str(sno_val).strip()
                
                # Skip header/duplicates/non-records
                if not e_code or e_code == "E. Code" or not sno_str.replace(".0", "").isdigit():
                    r += 1
                    continue
                    
                status = str(sheet.cell_value(r, 13)).strip() # Column 14 (Status)
                if status == "Absent":
                    r += 1
                    continue
                    
                in_time_val = sheet.cell_value(r, 7) # Column 8 (InTime)
                out_time_val = sheet.cell_value(r, 8) # Column 9 (OutTime)
                
                # Convert In/Out values to string time representation
                def get_time_str(cell_val):
                    if not cell_val:
                        return ""
                    val_str = str(cell_val).strip()
                    if val_str == "--:--" or val_str == "0.0" or val_str == "0":
                        return ""
                    if isinstance(cell_val, float) and 0.0 < cell_val < 1.0:
                        total_minutes = int(cell_val * 24 * 60)
                        hours = total_minutes // 60
                        minutes = total_minutes % 60
                        return f"{hours:02d}:{minutes:02d}"
                    return val_str
                    
                in_time_str = get_time_str(in_time_val)
                out_time_str = get_time_str(out_time_val)
                
                # Skip if no punches
                if not in_time_str and not out_time_str:
                    r += 1
                    continue
                    
                # Find employee
                from models.employee import Employee
                employee = Employee.query.filter_by(employee_id=e_code).first()
                if not employee:
                    print(f"Excel skip: Employee '{e_code}' not found")
                    r += 1
                    continue
                    
                cache_key = (employee.user_id, parsed_date)
                if cache_key in batch_attendance:
                    attendance = batch_attendance[cache_key]
                else:
                    attendance = Attendance.query.filter_by(
                        user_id=employee.user_id,
                        attendance_date=parsed_date
                    ).first()
                    
                    if not attendance:
                        attendance = Attendance(
                            user_id=employee.user_id,
                            attendance_date=parsed_date,
                            status="Present",
                            shift_timing=employee.shift_timing or "General Shift"
                        )
                        db.session.add(attendance)
                    batch_attendance[cache_key] = attendance
                    
                # Parse log datetime
                if in_time_str:
                    time_parts = list(map(int, in_time_str.split(":")))
                    card_in_dt = datetime.combine(parsed_date, time(time_parts[0], time_parts[1]))
                    if not attendance.card_check_in:
                        attendance.card_check_in = card_in_dt
                    else:
                        attendance.card_check_in = min(attendance.card_check_in, card_in_dt)
                        
                if out_time_str:
                    time_parts = list(map(int, out_time_str.split(":")))
                    card_out_dt = datetime.combine(parsed_date, time(time_parts[0], time_parts[1]))
                    if not attendance.card_check_out:
                        attendance.card_check_out = card_out_dt
                    else:
                        attendance.card_check_out = max(attendance.card_check_out, card_out_dt)
                        
                # Calculate hours
                if attendance.card_check_in and attendance.card_check_out:
                    total_seconds = (attendance.card_check_out - attendance.card_check_in).total_seconds()
                    hours_decimal = max(total_seconds, 0) / 3600
                    attendance.card_working_hours = int(hours_decimal * 100) / 100
                else:
                    attendance.card_working_hours = 0.0
                    
                # Recalculate Status using standard engine (respecting PM Mode rules)
                calculate_attendance_status(attendance)
                    
                processed_count += 1
                
                # Emit socket event
                try:
                    from extensions import socketio
                    web_in = attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None
                    web_out = attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None
                    card_in = attendance.card_check_in.strftime("%I:%M %p") if attendance.card_check_in else None
                    card_out = attendance.card_check_out.strftime("%I:%M %p") if attendance.card_check_out else None
                    
                    payload = {
                        "id": employee.id,
                        "user_id": employee.user_id,
                        "attendance_status": attendance.status,
                        "check_in": web_in,
                        "check_out": web_out,
                        "working_hours": attendance.total_hours or 0.0,
                        "card_check_in": card_in,
                        "card_check_out": card_out,
                        "card_working_hours": attendance.card_working_hours or 0.0,
                        "shift": employee.shift_timing or "General Shift",
                        "manager_status": attendance.manager_status or "Pending",
                        "checked_in": (attendance.check_in is not None and attendance.check_out is None),
                        "card_checked_in": (attendance.card_check_in is not None and attendance.card_check_out is None),
                    }
                    socketio.emit("attendance_update", payload)
                except Exception as se:
                    print("Socket emit error during Excel upload:", se)
                    
                r += 1
                
            db.session.commit()
            return jsonify({"success": True, "message": f"Successfully processed {processed_count} employee records"}), 200
        else:
            return jsonify({"success": False, "error": "Only .xls legacy format is currently supported"}), 400
            
    except Exception as e:
        db.session.rollback()
        print("EXCEL UPLOAD ERROR:", str(e))
        return jsonify({"success": False, "error": str(e)}), 500
@attendance_bp.route("/update-attendance-record", methods=["POST"])
@jwt_required()
def update_attendance_record():
    try:
        from models.attendance import Attendance
        from models.employee import Employee
        from models.user import User
        
        current_user_id = get_jwt_identity()
        current_user = User.query.get(int(current_user_id))
        
        # Verify if caller is manager/admin/hr
        if not current_user or current_user.access_level.lower() not in ["manager", "admin", "hr", "team_lead", "team lead", "service_manager", "service manager", "lead"]:
            return jsonify({"success": False, "error": "Access denied"}), 403
            
        data = request.json
        employee_id = data.get("employee_id") # can be int id
        attendance_date_str = data.get("attendance_date") # YYYY-MM-DD
        status = data.get("status")
        
        check_in_str = data.get("check_in") # HH:MM AM/PM or None
        check_out_str = data.get("check_out") # HH:MM AM/PM or None
        card_check_in_str = data.get("card_check_in") # HH:MM AM/PM or None
        card_check_out_str = data.get("card_check_out") # HH:MM AM/PM or None
        
        emp = None
        try:
            emp = Employee.query.get(int(employee_id))
        except Exception:
            pass
        if not emp:
            emp = Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not emp:
            return jsonify({"success": False, "error": f"Employee not found for ID: {employee_id}"}), 404
            
        att_date = datetime.strptime(attendance_date_str, "%Y-%m-%d").date()
        
        attendance = Attendance.query.filter_by(
            user_id=emp.user_id,
            attendance_date=att_date
        ).first()
        
        # Parse helper for check-in/out times (HH:MM AM/PM to datetime)
        def parse_time_str(time_str, base_date):
            if not time_str or time_str == "-":
                return None
            try:
                # Expecting format like "09:00 AM"
                t = datetime.strptime(time_str.strip(), "%I:%M %p").time()
                return datetime.combine(base_date, t)
            except ValueError:
                try:
                    # Fallback to "09:00:00" format
                    t = datetime.strptime(time_str.strip(), "%H:%M:%S").time()
                    return datetime.combine(base_date, t)
                except ValueError:
                    try:
                        # Fallback to "09:00" format
                        t = datetime.strptime(time_str.strip(), "%H:%M").time()
                        return datetime.combine(base_date, t)
                    except ValueError:
                        return None

        parsed_check_in = parse_time_str(check_in_str, att_date)
        parsed_check_out = parse_time_str(check_out_str, att_date)
        parsed_card_check_in = parse_time_str(card_check_in_str, att_date)
        parsed_card_check_out = parse_time_str(card_check_out_str, att_date)
        
        lunch_minutes = int(data.get("lunch_minutes") or 0)
        tea_minutes = int(data.get("tea_minutes") or 0)
        paused_minutes = int(data.get("paused_minutes") or 0)
        added_minutes = int(data.get("added_minutes") if data.get("added_minutes") is not None else (data.get("addedMinutes") or 0))
        remarks = (data.get("remarks") or data.get("reason") or data.get("comment") or "").strip()

        if not remarks:
            return jsonify({"success": False, "error": "Reason/Remarks is mandatory when modifying attendance details"}), 400

        if not attendance:
            # Create a new attendance record if it doesn't exist
            attendance = Attendance(
                user_id=emp.user_id,
                attendance_date=att_date,
                status=status,
                check_in=parsed_check_in,
                check_out=parsed_check_out,
                card_check_in=parsed_card_check_in,
                card_check_out=parsed_card_check_out,
                lunch_minutes=lunch_minutes,
                tea_minutes=tea_minutes,
                paused_minutes=paused_minutes,
                added_minutes=added_minutes,
                remarks=remarks,
                total_break_minutes=lunch_minutes + tea_minutes,
                manager_status="Approved"
            )
            db.session.add(attendance)
        else:
            # Update existing record
            attendance.status = status
            attendance.check_in = parsed_check_in
            attendance.check_out = parsed_check_out
            attendance.card_check_in = parsed_card_check_in
            attendance.card_check_out = parsed_card_check_out
            attendance.lunch_minutes = lunch_minutes
            attendance.tea_minutes = tea_minutes
            attendance.paused_minutes = paused_minutes
            attendance.added_minutes = added_minutes
            attendance.remarks = remarks
            attendance.total_break_minutes = lunch_minutes + tea_minutes
            attendance.manager_status = "Approved"

        # Calculate card working hours first so status calculation knows biometric hours
        if attendance.card_check_in and attendance.card_check_out:
            diff_seconds = (attendance.card_check_out - attendance.card_check_in).total_seconds()
            attendance.card_working_hours = max(0.0, round(diff_seconds / 3600.0, 2))
        else:
            attendance.card_working_hours = 0.0

        # Calculate working hours if both check-in and check-out are present
        if attendance.check_in and attendance.check_out:
            diff_seconds = (attendance.check_out - attendance.check_in).total_seconds()
            break_minutes = attendance.total_break_minutes or 0
            gap_minutes = attendance.total_gap_minutes or 0
            paused_minutes = attendance.paused_minutes or 0
            diff_seconds -= (break_minutes + gap_minutes + paused_minutes) * 60
            attendance.total_hours = max(0.0, int((diff_seconds / 3600.0) * 100) / 100)

            # Store the raw worked hours (before permission is added to status calculation)
            raw_total_hours = attendance.total_hours

            calculate_attendance_status(attendance)

            # Ensure total_hours stays as raw worked time (permission used only for status, not stored in total_hours)
            attendance.total_hours = raw_total_hours
        else:
            calculate_attendance_status(attendance)
            
        db.session.commit()
        return jsonify({"success": True, "message": "Attendance record updated successfully"})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@attendance_bp.route("/trigger-db-sync", methods=["POST"])
def trigger_db_sync():
    try:
        mysql_host = os.environ.get("MYSQL_BIOMETRIC_HOST", "10.1.1.18")
        mysql_port = int(os.environ.get("MYSQL_BIOMETRIC_PORT", 3306))
        mysql_user = os.environ.get("MYSQL_BIOMETRIC_USER", "Muralibalu")
        mysql_password = os.environ.get("MYSQL_BIOMETRIC_PASSWORD", "Murali@12")
        mysql_db = os.environ.get("MYSQL_BIOMETRIC_DB", "TimeTrack")

        if not mysql_password:
            return jsonify({
                "success": False,
                "error": "MYSQL_BIOMETRIC_PASSWORD is not set in environment (.env)"
            }), 400

        # 1. Connect to MySQL database
        connection = pymysql.connect(
            host=mysql_host,
            port=mysql_port,
            user=mysql_user,
            password=mysql_password,
            database=mysql_db,
            cursorclass=pymysql.cursors.DictCursor,
            connect_timeout=5,
            read_timeout=30,
            write_timeout=30
        )
        
        # 2. Query absolute MIN and MAX punch times per employee per day for the last 30 days
        with connection.cursor() as cursor:
            sql = """
                SELECT 
                    EmployeeCode,
                    MIN(LogDateTime) AS FirstPunch,
                    MAX(LogDateTime) AS LastPunch
                FROM AttendanceLogs
                WHERE LogDate >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
                  AND LogDate < CURDATE()
                GROUP BY EmployeeCode, LogDate
            """
            cursor.execute(sql)
            rows = cursor.fetchall()
            
        connection.close()
        
        if not rows:
            return jsonify({
                "success": True,
                "message": "No biometric logs found in MySQL for the last 30 days"
            }), 200

        # 3. Process logs directly per employee per day
        processed_count = 0
        
        for row in rows:
            emp_code = str(row["EmployeeCode"]).strip()
            first_punch = row["FirstPunch"]
            last_punch = row["LastPunch"]

            if not first_punch:
                continue

            employee = Employee.query.filter_by(employee_id=emp_code).first()
            if not employee:
                continue

            att_date = first_punch.date()

            # Ignore same day (today) entries
            if att_date == get_ist_today():
                continue

            # Find existing or create new attendance
            attendance = Attendance.query.filter_by(
                user_id=employee.user_id,
                attendance_date=att_date
            ).first()

            # Determine target values
            target_check_in = first_punch
            target_check_out = last_punch if last_punch != first_punch else None

            # Skip if we already have the exact same biometric details in the DB
            # (No need to update same date details if already synced and identical)
            if attendance:
                if attendance.card_check_in == target_check_in and attendance.card_check_out == target_check_out:
                    continue

            if not attendance:
                attendance = Attendance(
                    user_id=employee.user_id,
                    attendance_date=att_date,
                    status="Present",
                    shift_timing=employee.shift_timing or "General Shift"
                )
                db.session.add(attendance)

            # Update biometric check-in and check-out
            attendance.card_check_in = target_check_in
            attendance.card_check_out = target_check_out

            # Recalculate card working hours
            if attendance.card_check_in and attendance.card_check_out:
                total_seconds = (attendance.card_check_out - attendance.card_check_in).total_seconds()
                hours_decimal = max(total_seconds, 0) / 3600
                attendance.card_working_hours = int(hours_decimal * 100) / 100
            else:
                attendance.card_working_hours = 0.0

            # Recalculate status
            calculate_attendance_status(attendance)

            processed_count += 1

            # Emit Socket.IO updates for live dashboard
            try:
                from extensions import socketio
                web_in_str = attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None
                web_out_str = attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None
                card_in_str = attendance.card_check_in.strftime("%I:%M %p") if attendance.card_check_in else None
                card_out_str = attendance.card_check_out.strftime("%I:%M %p") if attendance.card_check_out else None

                # Determine UI status
                ui_status = "Absent"
                if attendance.check_in or attendance.card_check_in:
                    if attendance.check_in and not attendance.check_out:
                        ui_status = "Present"
                    elif attendance.check_out or attendance.card_check_out:
                        from datetime import date
                        is_today = (attendance.attendance_date == date.today())
                        if is_today and attendance.card_check_out and not attendance.check_out:
                            punch_out_hour = attendance.card_check_out.hour
                            working_hrs = attendance.card_working_hours or 0.0
                            if punch_out_hour >= 15 or working_hrs >= 4.0:
                                ui_status = "Checked Out"
                            else:
                                ui_status = "Present"
                        else:
                            ui_status = "Checked Out"
                    else:
                        ui_status = "Present"
                else:
                    ui_status = "Absent"

                payload = {
                    "id": employee.id,
                    "user_id": employee.user_id,
                    "attendance_status": ui_status,
                    "check_in": web_in_str,
                    "check_out": web_out_str,
                    "working_hours": attendance.total_hours or 0.0,
                    "card_check_in": card_in_str,
                    "card_check_out": card_out_str,
                    "card_working_hours": attendance.card_working_hours or 0.0,
                    "shift": employee.shift_timing or "General Shift",
                    "manager_status": attendance.manager_status or "Pending",
                    "checked_in": (attendance.check_in is not None and attendance.check_out is None),
                    "card_checked_in": (attendance.card_check_in is not None and attendance.card_check_out is None),
                }
                socketio.emit("attendance_update", payload)
            except Exception as se:
                print("Socket emit error during db sync:", se)

        db.session.commit()
        return jsonify({
            "success": True,
            "message": f"Successfully synced {processed_count} logs from Biometric DB"
        }), 200

    except Exception as e:
        db.session.rollback()
        print("DB SYNC TRIGGER ERROR:", str(e))
        return jsonify({
            "success": False,
            "error": f"Failed to sync database: {str(e)}"
        }), 500


@attendance_bp.route("/db-check", methods=["GET"])
def db_check_temp():
    try:
        from models.employee import Employee
        from models.attendance import Attendance
        employees = Employee.query.all()
        emp_list = []
        for emp in employees:
            emp_list.append({
                "id": emp.id,
                "user_id": emp.user_id,
                "name": f"{emp.first_name} {emp.last_name}",
                "manager": emp.reporting_manager,
                "employee_id": emp.employee_id
            })
        
        regs = Attendance.query.filter((Attendance.is_regularization == True) | (Attendance.manager_status == "Clarification Provided")).all()
        reg_list = []
        for rec in regs:
            reg_list.append({
                "id": rec.id,
                "user_id": rec.user_id,
                "date": str(rec.attendance_date),
                "check_in": str(rec.check_in),
                "check_out": str(rec.check_out),
                "manager_status": rec.manager_status,
                "is_regularization": rec.is_regularization,
                "reason": rec.regularization_reason
            })
            
        return jsonify({
            "employees": emp_list,
            "regularizations": reg_list
        })
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------------------------------
# Pending Attendance — 25th→24th Cycle
# ---------------------------------------------------------------------------

@attendance_bp.route("/pending-cycle/<int:manager_user_id>", methods=["GET"])
def get_pending_cycle_attendance(manager_user_id):
    """
    Return all attendance records for the manager's reporting team that are
    still Pending within the current 25th-of-last-month → 24th-of-this-month
    payroll cycle (IST timezone).
    """
    try:
        import calendar

        # ── 1. Calculate cycle boundaries in IST (no third-party deps) ──────
        ist_today = datetime.now(ZoneInfo("Asia/Kolkata")).date()
        y, m, d = ist_today.year, ist_today.month, ist_today.day

        if d >= 25:
            cycle_start = ist_today.replace(day=25)
            # 24th of next month
            if m == 12:
                cycle_end = ist_today.replace(year=y + 1, month=1, day=24)
            else:
                cycle_end = ist_today.replace(month=m + 1, day=24)
        else:
            # 25th of previous month
            if m == 1:
                cycle_start = ist_today.replace(year=y - 1, month=12, day=25)
            else:
                cycle_start = ist_today.replace(month=m - 1, day=25)
            cycle_end = ist_today.replace(day=24)

        # ── 2. Resolve manager's full name ──────────────────────────────────
        manager_emp = Employee.query.filter_by(user_id=manager_user_id).first()
        if not manager_emp:
            # Try to look up via User table
            manager_user = User.query.filter_by(id=manager_user_id).first()
            manager_full_name = manager_user.full_name if manager_user else None
        else:
            manager_full_name = f"{manager_emp.first_name} {manager_emp.last_name}".strip()

        if not manager_full_name:
            return jsonify({"success": False, "error": "Manager not found"}), 404

        # ── 3. Find reporting team (Admins and HR see all, Managers see only their team)
        user = User.query.get(manager_user_id)
        is_admin = False
        if user:
            role_name = (user.role.name or "").lower() if user.role else ""
            access_level = (user.access_level or "").lower()
            if "admin" in role_name or "admin" in access_level or "hr" in role_name or "hr" in access_level:
                is_admin = True

        from routes.employees import is_manager_match
        all_employees = Employee.query.all()

        if is_admin:
            reporting_team = [emp for emp in all_employees if emp.user_id != manager_user_id]
        else:
            reporting_team = [
                emp for emp in all_employees
                if emp.user_id != manager_user_id and is_manager_match(emp.reporting_manager, manager_full_name)
            ]

        if not reporting_team:
            return jsonify({
                "success": True,
                "cycle_start": str(cycle_start),
                "cycle_end": str(cycle_end),
                "pending_count": 0,
                "records": []
            })

        team_user_ids = [emp.user_id for emp in reporting_team if emp.user_id]
        team_by_user_id = {emp.user_id: emp for emp in reporting_team}

        # Calculate the last working day (yesterday) to exclude it from cycle view (it is shown in Yesterday Summary card)
        last_working_day = get_last_working_day(ist_today - timedelta(days=1))

        # ── 4. Query pending attendance for the cycle (excluding today's active date and yesterday's summary date)
        pending_records = Attendance.query.filter(
            Attendance.user_id.in_(team_user_ids),
            Attendance.attendance_date <= cycle_end,
            Attendance.attendance_date < ist_today,
            Attendance.attendance_date != last_working_day,
            Attendance.manager_status == "Pending",
            Attendance.status != "Leave",
        ).order_by(Attendance.attendance_date.desc()).all()

        # ── 5. Serialise ────────────────────────────────────────────────────
        def fmt_time(dt):
            if not dt:
                return "—"
            try:
                return dt.strftime("%I:%M %p")
            except Exception:
                return str(dt)

        results = []
        for rec in pending_records:
            emp = team_by_user_id.get(rec.user_id)
            if not emp:
                continue

            from models.shift_request import ShiftRequest
            import re
            wages_candidates = ShiftRequest.query.filter(
                ShiftRequest.employee_id == emp.employee_id,
                ShiftRequest.request_type == "One Day Wages",
                ShiftRequest.from_date <= rec.attendance_date,
                ShiftRequest.to_date >= rec.attendance_date
            ).order_by(ShiftRequest.id.desc()).all()

            wages_req = None
            is_ot_wage = False
            for w in wages_candidates:
                is_ot = "Overtime Compensation" in (w.reason or "") or "Day(s) ODW" in (w.requested_shift or "")
                if is_ot:
                    ot_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', w.reason or ''))
                    if str(rec.attendance_date) in ot_dates:
                        wages_req = w
                        is_ot_wage = True
                        break
                else:
                    wages_req = w
                    is_ot_wage = False
                    break

            wages_status = wages_req.status if wages_req else None
            wages_type = "overtime" if is_ot_wage else ("standard" if wages_req else None)
            is_one_day_wages_final = (wages_req is not None)

            results.append({
                "id":                   rec.id,
                "db_employee_id":       emp.id,
                "employee_id":          emp.employee_id or "",
                "employee_name":        f"{emp.first_name} {emp.last_name}".strip(),
                "department":           emp.department or "",
                "designation":          emp.designation or "",
                "attendance_date":      str(rec.attendance_date),
                "web_checkin":          fmt_time(rec.check_in),
                "web_checkout":         fmt_time(rec.check_out),
                "biometric_checkin":    fmt_time(rec.card_check_in),
                "biometric_checkout":   fmt_time(rec.card_check_out),
                "working_hours":        round(rec.total_hours or 0, 2),
                "status":               rec.status or "Absent",
                "used_weekly_grace":    getattr(rec, "used_weekly_grace", False),
                "manager_status":       rec.manager_status or "Pending",
                "check_in":             fmt_time(rec.check_in),
                "check_out":            fmt_time(rec.check_out),
                "lunch_minutes":        rec.lunch_minutes or 0,
                "tea_minutes":          rec.tea_minutes or 0,
                "total_break_minutes":  rec.total_break_minutes or 0,
                "clarification_history": rec.clarification_history or [],
                "reporting_manager":    manager_full_name,
                "is_one_day_wages":     is_one_day_wages_final,
                "wages_status":         wages_status,
                "wages_type":           wages_type,
            })

        return jsonify({
            "success":      True,
            "cycle_start":  str(cycle_start),
            "cycle_end":    str(cycle_end),
            "pending_count": len(results),
            "records":      results,
        })

    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"success": False, "error": str(e)}), 500