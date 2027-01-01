# pyrefly: ignore [missing-import]
from utils.compat import Blueprint, request, jsonify, Response
from models.database import db
from models.employee import Employee
from datetime import date, timedelta, datetime
from zoneinfo import ZoneInfo
import traceback
import base64
import json
import os
from models.user import User
from middleware.auth import auth_required
from models.attendance import Attendance
from models.user import Role, Team
from services.leave_balance_service import update_leave_balance
from models.leave import LeaveRequest
from models.shift_request import ShiftRequest
from models.user import User, Role, Team
from sqlalchemy import extract, or_, event
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError
from datetime import time
from utils.employee_cache import get_all_employees_cached, invalidate_employee_cache
from utils.uploads import get_upload_path, ensure_upload_dir

from utils.redis_client import get_redis as _get_redis, cache_get_json, cache_set_json

employees_bp = Blueprint("employees", __name__)

TEAM_OVERVIEW_VER_KEY = "peoplehub:api:team_overview:ver"
TEAM_OVERVIEW_CACHE_TTL = 30


def _get_team_overview_cache_ver() -> str:
    r = _get_redis()
    if r is None:
        return "0"
    try:
        v = r.get(TEAM_OVERVIEW_VER_KEY)
        return v.decode() if isinstance(v, bytes) else (str(v) if v is not None else "0")
    except Exception:
        return "0"


def invalidate_team_overview_cache():
    r = _get_redis()
    if r is None:
        return
    try:
        r.incr(TEAM_OVERVIEW_VER_KEY)
    except Exception:
        pass


@event.listens_for(Session, "before_flush")
def _mark_team_overview_changes(session, flush_context, instances):
    for obj in list(session.new) + list(session.dirty) + list(session.deleted):
        if isinstance(obj, Employee):
            session.info["employee_cache_changed"] = True
            session.info["team_overview_changed"] = True
        elif isinstance(obj, (Team, User, Role, ShiftRequest)):
            session.info["team_overview_changed"] = True


@event.listens_for(Session, "after_commit")
def _invalidate_team_overview_after_commit(session):
    if session.info.pop("employee_cache_changed", False):
        invalidate_employee_cache()
    if session.info.pop("team_overview_changed", False):
        invalidate_team_overview_cache()


@event.listens_for(Session, "after_rollback")
def _clear_team_overview_flag(session):
    session.info.pop("employee_cache_changed", None)
    session.info.pop("team_overview_changed", None)

import os

def is_image_path(val):
    if not val:
        return False
    try:
        if isinstance(val, bytes):
            decoded = val.decode('utf-8')
        else:
            decoded = str(val)
        return decoded.startswith("employees/")
    except Exception:
        return False

def get_profile_image_url(emp):
    if not emp or not emp.profile_image:
        return None
    try:
        if isinstance(emp.profile_image, bytes):
            decoded = emp.profile_image.decode('utf-8')
        else:
            decoded = str(emp.profile_image)
        if decoded.startswith("employees/"):
            return f"/uploads/{decoded}"
    except Exception:
        pass
    emp_code = getattr(emp, "employee_id", None)
    return f"/api/employees/image/{emp_code}" if emp_code else None

def save_profile_image_data(employee_id, filename, image_data):
    ext = os.path.splitext(filename or "profile.jpg")[1].lower() or ".jpg"
    if ext not in [".jpg", ".jpeg", ".png", ".gif", ".webp"]:
        ext = ".jpg"
    
    target_dir = ensure_upload_dir("employees", str(employee_id))
    
    target_filename = f"profile{ext}"
    target_path = os.path.join(target_dir, target_filename)
    
    with open(target_path, "wb") as f:
        f.write(image_data)
        
    db_path = f"employees/{employee_id}/{target_filename}"
    return db_path.encode('utf-8')

def is_document_path(val):
    if not val:
        return False
    try:
        if isinstance(val, bytes):
            decoded = val.decode('utf-8')
        else:
            decoded = str(val)
        return decoded.startswith("employees/") and not "profile." in decoded
    except Exception:
        return False

def save_employee_document_data(employee_id, doc_type, filename, file_data):
    ext = os.path.splitext(filename or "document.pdf")[1].lower() or ".pdf"
    
    target_dir = ensure_upload_dir("employees", str(employee_id))
    
    target_filename = f"{doc_type}{ext}"
    target_path = os.path.join(target_dir, target_filename)
    
    with open(target_path, "wb") as f:
        f.write(file_data)
        
    db_path = f"employees/{employee_id}/{target_filename}"
    return db_path.encode('utf-8')

def _parse_time(t_val):
    if not t_val:
        return None
    if isinstance(t_val, time):
        return t_val
    if isinstance(t_val, datetime):
        return t_val.time()
    if isinstance(t_val, str):
        t_clean = t_val.strip()
        for fmt in ("%H:%M:%S", "%H:%M", "%I:%M %p", "%I:%M%p"):
            try:
                return datetime.strptime(t_clean, fmt).time()
            except ValueError:
                continue
    return None

@employees_bp.route("/", methods=["POST"])
def create_employee():
    try:
        data = request.form


        # ---------------------------------
        # Profile Image
        # ---------------------------------
        image = request.files.get("profile_image")

        image_data = None
        if image:
            image_bytes = image.read()
            if len(image_bytes) > 50 * 1024:
                return jsonify({"success": False, "error": "Profile photo must be less than 50KB"}), 400
            
            emp_id = data.get("employee_id")
            if emp_id:
                image_data = save_profile_image_data(emp_id, image.filename, image_bytes)

        # ---------------------------------
        # Joining Date
        # ---------------------------------
        joining_date = None

        if data.get("joining_date"):
            joining_date = datetime.strptime(
                data["joining_date"],
                "%Y-%m-%d"
            ).date()

        # ---------------------------------
        # Create User Automatically
        # ---------------------------------
        role_id = data.get("role_id")
        team_id = data.get("team_id")

        if not role_id:
            return jsonify({
                "success": False,
                "error": "Role is required"
            }), 400

        if not team_id:
            return jsonify({
                "success": False,
                "error": "Team is required"
            }), 400

        # Check Company Email
        existing_user = User.query.filter_by(
            company_email=data.get("company_email")
        ).first()

        if existing_user:
            return jsonify({
                "success": False,
                "error": "Company Email already exists."
            }), 400

        user = User(
            full_name=f"{data.get('first_name')} {data.get('last_name')}".strip(),
            email=data.get("email"),
            company_email=data.get("company_email"),
            role_id=int(role_id),
            team_id=int(team_id),
            access_level=data.get("access_level"),
            status="active"
        )

        # Hash Password
        user.set_password(data.get("password"))

        db.session.add(user)
        db.session.flush()   # Get user.id without committing

        # ---------------------------------
        # Create Employee
        # ---------------------------------
        employee = Employee(

            user_id=user.id,

            employee_id=data.get("employee_id"),

            first_name=data.get("first_name"),
            last_name=data.get("last_name"),

            email=data.get("email"),
            phone=data.get("phone"),

            team_id=int(team_id),

            department=data.get("department"),
            designation=data.get("designation") or data.get("role"),

            profile_image=image_data,

            reporting_manager=data.get("reporting_manager"),
            reporting_manager_id=(data.get("reporting_manager_id") or "").strip() or None,

            joining_date=joining_date,
            shift_timing=data.get("shift_timing"),
            work_mode=data.get("work_mode", "Office"),

            salary=float(data.get("salary") or 0),

            pf_number=data.get("pf_number"),
            uan_number=data.get("uan_number"),
            esi_number=data.get("esi_number"),

            profile_completed=False,

            is_first_login=True,

            status="Active"
        )

        db.session.add(employee)

        db.session.commit()
        invalidate_employee_cache()


        return jsonify({
            "success": True,
            "message": "Employee & User Created Successfully",
            "employee_id": employee.employee_id,
            "user_id": user.id,
            "employee_db_id": employee.id
        }), 201

    except IntegrityError as e:
        db.session.rollback()
        error_msg = str(e.orig)
        message = "A record with this information already exists."
        
        if "users_email_key" in error_msg:
            message = "This email address is already registered."
        elif "employee_id" in error_msg:
            message = "This Employee ID is already in use."
        elif "company_email" in error_msg:
            message = "This company email is already registered."
            
        return jsonify({
            "success": False,
            "message": message,
            "error": error_msg
        }), 400
    except Exception as e:
        traceback.print_exc()
        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500

# ======================================
# GET ALL EMPLOYEES
# FOR ADMIN DROPDOWN
# ======================================
@employees_bp.route("/", methods=["GET"])
def get_employees():
    import json
    # Only an explicit query param bypasses the cache. Browsers send
    # Cache-Control: no-cache on hard reloads, which used to send every
    # reload straight to Postgres.
    fresh = (
        request.args.get("fresh") == "true"
        or request.args.get("force") == "true"
    )
    r = _get_redis()
    cache_key = "peoplehub:api:employees:active:v2"
    if r and not fresh:
        try:
            cached = r.get(cache_key)
            if cached:
                from utils.compat import Response
                return Response(cached, mimetype="application/json")
        except Exception:
            pass

    employees = [e for e in get_all_employees_cached(force=fresh) if (e.status or "").lower() != "inactive"]

    # Build a fast lookup map of unique manager full name -> employee_id from active employees
    manager_id_map = {}
    for e in employees:
        if e.employee_id:
            full_name = f"{e.first_name or ''} {e.last_name or ''}".strip().lower()
            if full_name:
                if full_name in manager_id_map:
                    manager_id_map[full_name] = None  # Ambiguous duplicate name
                else:
                    manager_id_map[full_name] = str(e.employee_id)

    today = date.today()
    user_ids = [e.user_id for e in employees if e.user_id]
    emp_ids = [e.employee_id for e in employees if e.employee_id]

    # Batch load all attendances, users, and approved leaves (eliminates ~400 N+1 queries)
    attendances_by_user = {}
    users_by_id = {}
    approved_leave_emp_ids = set()

    if user_ids:
        try:
            atts = Attendance.query.filter(
                Attendance.user_id.in_(user_ids),
                Attendance.attendance_date == today
            ).all()
            attendances_by_user = {a.user_id: a for a in atts}
        except Exception:
            pass

        try:
            usrs = User.query.filter(User.id.in_(user_ids)).all()
            users_by_id = {u.id: u for u in usrs}
        except Exception:
            pass

    if emp_ids:
        try:
            leaves = LeaveRequest.query.filter(
                LeaveRequest.employee_id.in_(emp_ids),
                LeaveRequest.status == "Approved",
                LeaveRequest.from_date <= today,
                LeaveRequest.to_date >= today
            ).all()
            approved_leave_emp_ids = {l.employee_id for l in leaves}
        except Exception:
            pass

    result = []
    for emp in employees:
        attendance = attendances_by_user.get(emp.user_id)
        user = users_by_id.get(emp.user_id)
        role_id = user.role_id if user else None
        team_id = emp.team_id or (user.team_id if user else None)

        explicit_mgr_id = (getattr(emp, "reporting_manager_id", None) or "").strip()
        if explicit_mgr_id:
            resolved_mgr_id = explicit_mgr_id
        else:
            mgr_name_clean = (emp.reporting_manager or "").strip().lower()
            resolved_mgr_id = manager_id_map.get(mgr_name_clean) or ""

        if emp.joining_date and today < emp.joining_date:
            status = "Not Joined"
        elif attendance:
            status = attendance.status
        elif emp.employee_id in approved_leave_emp_ids:
            status = "Leave"
        else:
            status = "Absent"

        result.append({
            "id": emp.id,
            "user_id": emp.user_id,
            "employee_id": emp.employee_id,
            "first_name": emp.first_name,
            "last_name": emp.last_name,
            "email": emp.email,
            "phone": emp.phone,
            "department": emp.department,
            "designation": emp.designation,
            "access_level": user.access_level if user else None,
            "role_id": role_id,
            "team_id": team_id,
            "reporting_manager": emp.reporting_manager,
            "reporting_manager_id": resolved_mgr_id,
            "manager_id": resolved_mgr_id,
            "shift_timing": emp.shift_timing,
            "work_mode": emp.work_mode,
            "status": status,
            "salary": emp.salary,
            "sick_leave": emp.sick_leave,
            "casual_leave": emp.casual_leave,
            "privilege_leave": emp.privilege_leave,
            "earned_leave": emp.privilege_leave,
            "joining_date": emp.joining_date.isoformat() if emp.joining_date else None,
            "is_active": emp.is_active if hasattr(emp, "is_active") and emp.is_active is not None else True,
            "deactivation_reason": emp.deactivation_reason if hasattr(emp, "deactivation_reason") else None,
            "last_working_date": emp.last_working_date.isoformat() if hasattr(emp, "last_working_date") and emp.last_working_date else None,
            "profile_image": get_profile_image_url(emp),
            "basic": emp.basic,
            "hra": emp.hra,
            "lta": emp.lta,
            "other_allowance": emp.other_allowance,
            "bank_name": emp.bank_name,
            "account_number": emp.account_number,
            "ifsc_code": emp.ifsc_code,
            "branch_code": emp.branch_code
        })

    payload_json = json.dumps(result)
    if r:
        try:
            r.setex(cache_key, 20, payload_json)
        except Exception:
            pass

    from utils.compat import Response
    return Response(payload_json, mimetype="application/json")

# ======================================
# DOWNLOAD EMPLOYEE DOCUMENT
# ======================================
@employees_bp.route("/<int:employee_id>/document/<string:doc_type>", methods=["GET"])
def download_employee_document(employee_id, doc_type):
    try:
        employee = Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not employee:
            return jsonify({"error": "Employee not found"}), 404
            
        file_data = None
        file_name = None
        
        if doc_type == "resume_file":
            file_data = employee.resume_file
            file_name = f"Resume_{employee.first_name}_{employee.last_name}.pdf"
        elif doc_type == "aadhaar_file":
            file_data = employee.aadhaar_file
            file_name = f"Aadhaar_{employee.first_name}_{employee.last_name}.pdf"
        elif doc_type == "pan_file":
            file_data = employee.pan_file
            file_name = f"PAN_{employee.first_name}_{employee.last_name}.pdf"
        elif doc_type == "degree_certificate":
            file_data = employee.degree_certificate
            file_name = f"Degree_{employee.first_name}_{employee.last_name}.pdf"
            
        if not file_data:
            return jsonify({"error": f"{doc_type} not found or not uploaded"}), 404

        if is_document_path(file_data):
            decoded_path = file_data.decode('utf-8') if isinstance(file_data, bytes) else str(file_data)
            full_path = get_upload_path(decoded_path)
            if os.path.exists(full_path):
                with open(full_path, "rb") as f:
                    file_data = f.read()
                orig_ext = os.path.splitext(full_path)[1]
                if orig_ext:
                    file_name = file_name.rsplit(".", 1)[0] + orig_ext
            else:
                return jsonify({"error": f"{doc_type} file not found on disk"}), 404
            
        mimetype = "application/octet-stream"
        if file_data.startswith(b"%PDF"):
            mimetype = "application/pdf"
            if not file_name.endswith(".pdf"):
                file_name += ".pdf"
        elif file_data.startswith(b"\x89PNG"):
            mimetype = "image/png"
            if not (file_name.endswith(".png") or file_name.endswith(".pdf")):
                file_name = file_name.rsplit(".", 1)[0] + ".png"
        elif file_data.startswith(b"\xff\xd8"):
            mimetype = "image/jpeg"
            if not (file_name.endswith(".jpg") or file_name.endswith(".jpeg") or file_name.endswith(".pdf")):
                file_name = file_name.rsplit(".", 1)[0] + ".jpg"
        
        return Response(
            file_data,
            mimetype=mimetype,
            headers={
                "Content-Disposition": f"attachment; filename={file_name}"
            }
        )
    except Exception as e:
        print("Download error:", traceback.format_exc())
        return jsonify({"error": str(e)}), 500

# ======================================
# GET SINGLE EMPLOYEE
# ======================================
@employees_bp.route("/<int:employee_id>", methods=["GET"])
def get_employee(employee_id):

    employee = Employee.query.filter_by(employee_id=str(employee_id)).first()
    if not employee:
        employee = Employee.query.get(employee_id)

    if not employee:
        return jsonify({
            "error": "Employee not found"
        }), 404

    user = User.query.get(employee.user_id) if employee.user_id else None
    user_email = user.email if (user and user.email) else employee.email

    return jsonify({
    "id": employee.id,
    "employee_id": employee.employee_id,

    "first_name": employee.first_name,
    "last_name": employee.last_name,

    "email": user_email,
    "phone": employee.phone,
    "alternate_phone": employee.alternate_phone,

    "department": employee.department,
    "designation": employee.designation,
    "role": employee.designation,

    "profile_image": get_profile_image_url(employee),

    "joining_date": (
        employee.joining_date.isoformat()
        if employee.joining_date else None
    ),

    "reporting_manager": employee.reporting_manager,
    "reporting_manager_id": getattr(employee, "reporting_manager_id", None),

    "salary": employee.salary,

    "dob": (
        employee.dob.isoformat()
        if employee.dob else None
    ),

    "gender": employee.gender,
    "marital_status": employee.marital_status,
    "blood_group": employee.blood_group,

    "pf_number": employee.pf_number,
    "uan_number": employee.uan_number,
    "esi_number": employee.esi_number,


"tenth_board": employee.tenth_board,
"twelfth_board": employee.twelfth_board,

"ug_university": employee.ug_university,
"pg_university": employee.pg_university,

    "address": employee.address,
    "city": employee.city,
    "state": employee.state,
    "country": employee.country,
    "pincode": employee.pincode,

    "bank_name": employee.bank_name,
    "account_number": employee.account_number,
    "ifsc_code": employee.ifsc_code,
    "branch_code": employee.branch_code,
    "basic": employee.basic,
    "hra": employee.hra,
    "lta": employee.lta,
    "other_allowance": employee.other_allowance,

    "pan_number": employee.pan_number,
    "aadhaar_number": employee.aadhaar_number,

    "qualification": employee.qualification,
    "college": employee.college,
    "passing_year": employee.passing_year,
    "percentage": employee.percentage,
    # 10th
"tenth_school": employee.tenth_school,
"tenth_percentage": employee.tenth_percentage,

# 12th
"twelfth_school": employee.twelfth_school,
"twelfth_percentage": employee.twelfth_percentage,

# UG
"ug_degree": employee.ug_degree,
"ug_college": employee.ug_college,
"ug_percentage": employee.ug_percentage,

# PG
"pg_degree": employee.pg_degree,
"pg_college": employee.pg_college,
"pg_percentage": employee.pg_percentage,
"additional_education": employee.additional_education,

# Experience
"previous_company": employee.previous_company,

"current_ctc": employee.current_ctc,
"expected_ctc": employee.expected_ctc,

"notice_period": employee.notice_period,

# Work Details
"employee_type": employee.employee_type,
"work_location": employee.work_location,
"shift_timing": employee.shift_timing,
"work_mode": employee.work_mode,

"probation_end_date": (
    employee.probation_end_date.isoformat()
    if employee.probation_end_date
    else None
),

# Emergency Contact
"emergency_contact_relation":
    employee.emergency_contact_relation,

    "total_experience": employee.total_experience,
    "skills": employee.skills,

    "emergency_contact_name": employee.emergency_contact_name,
    "emergency_contact_number": employee.emergency_contact_number,

    "status": employee.status,

    "profile_completed": employee.profile_completed,
    "is_first_login": employee.is_first_login,

    "user_id": employee.user_id,
    "sick_leave": employee.sick_leave,
    "casual_leave": employee.casual_leave,
    "privilege_leave": employee.privilege_leave,
    "earned_leave": employee.privilege_leave,

    "has_resume": employee.resume_file is not None,
    "has_aadhaar": employee.aadhaar_file is not None,
    "has_pan": employee.pan_file is not None,
    "has_degree": employee.degree_certificate is not None,

    # User account fields needed for edit modal
    "company_email": (
        User.query.get(employee.user_id).company_email
        if employee.user_id else employee.email
    ),
    "access_level": (
        User.query.get(employee.user_id).access_level
        if employee.user_id else None
    ),
    "team_id": employee.team_id,
    "role_id": (
        User.query.get(employee.user_id).role_id
        if employee.user_id else None
    ),
})



@employees_bp.route(
    "/image/<string:employee_id>",
    methods=["GET"]
)
def get_employee_image(employee_id):
    emp_code = str(employee_id).strip()
    employee = Employee.query.filter_by(employee_id=emp_code).first()
    if not employee and emp_code.isdigit():
        try:
            employee = Employee.query.get(int(emp_code))
        except Exception:
            employee = None

    if not employee:
        return jsonify({
            "error": "Employee not found"
        }), 404

    if not employee.profile_image:
        return jsonify({
            "error": "Image not found"
        }), 404

    if is_image_path(employee.profile_image):
        decoded_path = employee.profile_image.decode('utf-8') if isinstance(employee.profile_image, bytes) else str(employee.profile_image)
        full_path = get_upload_path(decoded_path)
        if os.path.exists(full_path):
            from utils.compat import send_file
            ext = os.path.splitext(full_path)[1].lower()
            mimetype = "image/png" if ext == ".png" else "image/jpeg"
            resp = send_file(full_path, mimetype=mimetype)
            resp.headers["Cache-Control"] = "public, max-age=0, must-revalidate"
            return resp
        # If the specific file is not yet on disk, return default avatar gracefully instead of 404
        from utils.compat import current_app, send_file
        default_avatar_path = os.path.join(current_app.root_path, "static", "default-avatar.png")
        if os.path.exists(default_avatar_path):
            resp = send_file(default_avatar_path, mimetype="image/png")
            resp.headers["Cache-Control"] = "public, max-age=3600"
            return resp
        return jsonify({
            "error": "Image file not found on disk"
        }), 404

    resp = Response(
        employee.profile_image,
        mimetype="image/jpeg"
    )
    resp.headers["Cache-Control"] = "public, max-age=0, must-revalidate"
    return resp

# ======================================
# EMPLOYEE PROFILE UPDATE
# ======================================
@employees_bp.route("/<int:employee_id>", methods=["PATCH"])
@auth_required
def update_employee_profile(employee_id):
    try:
        from utils.jwt_helper import get_jwt_identity
        current_user_id = get_jwt_identity()
        current_user = User.query.get(int(current_user_id))

        if not current_user:
            return jsonify({
                "error": "Current user not found"
            }), 404

        is_hr_or_admin = current_user.access_level.lower() in ["admin", "hr"]

        if not is_hr_or_admin:
            employee = Employee.query.filter_by(user_id=current_user.id).first()
        else:
            employee = Employee.query.filter_by(employee_id=str(employee_id)).first() or Employee.query.get(employee_id)

        if not employee:
            return jsonify({
                "error": "Employee not found"
            }), 404

        is_self = current_user.id == employee.user_id

        if not (is_hr_or_admin or is_self):
            return jsonify({
                "error": "Insufficient permissions to update this profile"
            }), 403

        user = User.query.get(employee.user_id)

        data = request.get_json(silent=True) or request.form or {}

        # Basic Employee Information (from directory edit)
        if data.get("employee_id") and is_hr_or_admin:
            employee.employee_id = data.get("employee_id")

        if data.get("first_name") and is_hr_or_admin:
            employee.first_name = data.get("first_name")

        if data.get("last_name") and is_hr_or_admin:
            employee.last_name = data.get("last_name")

        if data.get("email"):
            employee.email = data.get("email")
            if user:
                user.email = data.get("email")

        if data.get("phone"):
            employee.phone = data.get("phone")

        if data.get("joining_date") and is_hr_or_admin:
            employee.joining_date = datetime.strptime(
                data["joining_date"],
                "%Y-%m-%d"
            ).date()

        if data.get("salary") and is_hr_or_admin:
            employee.salary = float(data.get("salary") or 0)

        if data.get("team_id") and is_hr_or_admin:
            employee.team_id = data.get("team_id")

        if data.get("department") and is_hr_or_admin:
            employee.department = data.get("department")

        if data.get("designation") and is_hr_or_admin:
            employee.designation = data.get("designation")

        if data.get("role") and is_hr_or_admin:
            employee.designation = data.get("role")

        if data.get("reporting_manager") is not None and is_hr_or_admin:
            employee.reporting_manager = data.get("reporting_manager")

        if "reporting_manager_id" in data and is_hr_or_admin:
            employee.reporting_manager_id = (data.get("reporting_manager_id") or "").strip() or None

        if data.get("status") and is_hr_or_admin:
            employee.status = data.get("status")

        # Profile image
        profile_image = request.files.get("profile_image")
        if profile_image:
            image_bytes = profile_image.read()
            if len(image_bytes) > 50 * 1024:
                return jsonify({"success": False, "error": "Profile photo must be less than 50KB"}), 400
            emp_id = employee.employee_id or f"internal_{employee.id}"
            employee.profile_image = save_profile_image_data(emp_id, profile_image.filename, image_bytes)


        resume = request.files.get("resume_file")
        aadhaar = request.files.get("aadhaar_file")
        pan = request.files.get("pan_file")
        degree = request.files.get("degree_certificate")

        # Personal Details
        if data.get("dob"):
            employee.dob = datetime.strptime(
                data["dob"],
                "%Y-%m-%d"
            ).date()

        employee.gender = data.get(
            "gender",
            employee.gender
        )

        employee.marital_status = data.get(
            "marital_status",
            employee.marital_status
        )

        employee.blood_group = data.get(
            "blood_group",
            employee.blood_group
        )

        # PF
        employee.pf_number = data.get(
            "pf_number",
            employee.pf_number
        )

        employee.uan_number = data.get(
            "uan_number",
            employee.uan_number
        )

        employee.esi_number = data.get(
            "esi_number",
            employee.esi_number
        )

        # Boards
        employee.tenth_board = data.get(
            "tenth_board",
            employee.tenth_board
        )

        employee.twelfth_board = data.get(
            "twelfth_board",
            employee.twelfth_board
        )

        # Universities
        employee.ug_university = data.get(
            "ug_university",
            employee.ug_university
        )

        employee.pg_university = data.get(
            "pg_university",
            employee.pg_university
        )

        # Address
        employee.address = data.get(
            "address",
            employee.address
        )

        employee.city = data.get(
            "city",
            employee.city
        )

        employee.state = data.get(
            "state",
            employee.state
        )

        employee.country = data.get(
            "country",
            employee.country
        )

        employee.pincode = data.get(
            "pincode",
            employee.pincode
        )

        # Banking
        employee.bank_name = data.get(
            "bank_name",
            employee.bank_name
        )

        employee.account_number = data.get(
            "account_number",
            employee.account_number
        )

        employee.ifsc_code = data.get(
            "ifsc_code",
            employee.ifsc_code
        )

        employee.branch_code = data.get(
            "branch_code",
            employee.branch_code
        )

        employee.basic = data.get(
            "basic",
            employee.basic
        )

        employee.hra = data.get(
            "hra",
            employee.hra
        )

        employee.lta = data.get(
            "lta",
            employee.lta
        )

        employee.other_allowance = data.get(
            "other_allowance",
            employee.other_allowance
        )

        # Identity
        employee.pan_number = data.get(
            "pan_number",
            employee.pan_number
        )

        employee.aadhaar_number = data.get(
            "aadhaar_number",
            employee.aadhaar_number
        )

        # Existing Education
        employee.qualification = data.get(
            "qualification",
            employee.qualification
        )

        employee.college = data.get(
            "college",
            employee.college
        )

        employee.passing_year = data.get(
            "passing_year",
            employee.passing_year
        )

        employee.percentage = data.get(
            "percentage",
            employee.percentage
        )

        # 10th
        employee.tenth_school = data.get(
            "tenth_school",
            employee.tenth_school
        )

        employee.tenth_percentage = data.get(
            "tenth_percentage",
            employee.tenth_percentage
        )

        # 12th
        employee.twelfth_school = data.get(
            "twelfth_school",
            employee.twelfth_school
        )

        employee.twelfth_percentage = data.get(
            "twelfth_percentage",
            employee.twelfth_percentage
        )

        # UG
        employee.ug_degree = data.get(
            "ug_degree",
            employee.ug_degree
        )

        employee.ug_college = data.get(
            "ug_college",
            employee.ug_college
        )

        employee.ug_percentage = data.get(
            "ug_percentage",
            employee.ug_percentage
        )

        # PG
        employee.pg_degree = data.get(
            "pg_degree",
            employee.pg_degree
        )

        employee.pg_college = data.get(
            "pg_college",
            employee.pg_college
        )

        employee.pg_percentage = data.get(
            "pg_percentage",
            employee.pg_percentage
        )

        employee.additional_education = data.get(
            "additional_education",
            employee.additional_education
        )

        # Experience
        employee.total_experience = data.get(
            "total_experience",
            employee.total_experience
        )

        employee.previous_company = data.get(
            "previous_company",
            employee.previous_company
        )

        employee.current_ctc = (
            float(data["current_ctc"])
            if data.get("current_ctc")
            else None
        )

        employee.expected_ctc = (
            float(data["expected_ctc"])
            if data.get("expected_ctc")
            else None
        )

        employee.notice_period = data.get(
            "notice_period",
            employee.notice_period
        )

        # Skills
        employee.skills = data.get(
            "skills",
            employee.skills
        )

        # Work Details
        employee.employee_type = data.get(
            "employee_type",
            employee.employee_type
        )

        employee.work_location = data.get(
            "work_location",
            employee.work_location
        )

        employee.shift_timing = data.get(
            "shift_timing",
            employee.shift_timing
        )

        employee.work_mode = data.get(
            "work_mode",
            employee.work_mode
        )

        if data.get("probation_end_date"):
            employee.probation_end_date = datetime.strptime(
                data["probation_end_date"],
                "%Y-%m-%d"
            ).date()

        # Emergency Contact
        employee.emergency_contact_name = data.get(
            "emergency_contact_name",
            employee.emergency_contact_name
        )

        employee.emergency_contact_number = data.get(
            "emergency_contact_number",
            employee.emergency_contact_number
        )

        employee.emergency_contact_relation = data.get(
            "emergency_contact_relation",
            employee.emergency_contact_relation
        )

        # Profile Status
        employee.profile_completed = True

        # Documents
        emp_id = employee.employee_id or f"internal_{employee.id}"
        if resume:
            resume_bytes = resume.read()
            employee.resume_file = save_employee_document_data(emp_id, "resume_file", resume.filename, resume_bytes)

        if aadhaar:
            aadhaar_bytes = aadhaar.read()
            employee.aadhaar_file = save_employee_document_data(emp_id, "aadhaar_file", aadhaar.filename, aadhaar_bytes)

        if pan:
            pan_bytes = pan.read()
            employee.pan_file = save_employee_document_data(emp_id, "pan_file", pan.filename, pan_bytes)

        if degree:
            degree_bytes = degree.read()
            employee.degree_certificate = save_employee_document_data(emp_id, "degree_certificate", degree.filename, degree_bytes)

        employee.is_first_login = False

        # Sync corresponding User record
        if user and is_hr_or_admin:
            first = data.get("first_name", employee.first_name)
            last = data.get("last_name", employee.last_name)

            user.full_name = f"{first} {last}".strip()

            if data.get("email"):
                user.email = data.get("email")


            if data.get("access_level"):
                user.access_level = str(data.get("access_level")).strip()

            if data.get("team_id"):
                user.team_id = int(data.get("team_id"))

            if data.get("role_id"):
                user.role_id = int(data.get("role_id"))

            if data.get("status"):
                user.status = data.get("status")

        db.session.commit()
        invalidate_employee_cache()

        # Emit employee_profile_update socket event for real-time dashboard updates
        try:
            from extensions import socketio
            socketio.emit("employee_profile_update", {
                "id": employee.id,
                "user_id": employee.user_id,
                "first_name": employee.first_name,
                "last_name": employee.last_name,
                "email": employee.email,
                "phone": employee.phone,
                "designation": employee.designation,
                "department": employee.department,
                "shift": employee.shift_timing or "General Shift",
                "work_mode": employee.work_mode,
                "status": employee.status,
                "access_level": user.access_level if user else None
            })
        except Exception as socket_err:
            print("Failed to emit profile socket:", str(socket_err))

        return jsonify({
            "success": True,
            "message": "Profile Updated Successfully"
        })

    except Exception as e:
        traceback.print_exc()
        db.session.rollback()

        return jsonify({
            "success": False,
            "error": str(e)
        }), 500 
@employees_bp.route('/list', methods=['GET'])
def get_employees_list():
    employees = [e for e in get_all_employees_cached() if (e.status or "").lower() != "inactive"]

    return jsonify([
        {
            "id": emp.id,
            "employee_id": emp.employee_id,
            "name": f"{emp.first_name} {emp.last_name}",
            "department": emp.department,
            "designation": emp.designation,
            "role": emp.designation,
            "work_mode": emp.work_mode
        }
        for emp in employees
    ])
    
@employees_bp.route('/test')
def test():
    return jsonify({"message":"working"})



@employees_bp.route("/birthdays/today", methods=["GET"])
def today_birthdays():
    try:
        today = date.today()
        sender_id = request.args.get("sender_id")

        employees = Employee.query.filter(
            Employee.dob.isnot(None),
            extract("month", Employee.dob) == today.month,
            extract("day", Employee.dob) == today.day,
            Employee.is_active != False
        ).all()

        already_wished_ids = []
        if sender_id:
            from models.birthday_wish import BirthdayWish
            sender_emp = Employee.query.filter(Employee.employee_id == str(sender_id)).first()
            actual_sender_pk = sender_emp.id if sender_emp else None
            if actual_sender_pk:
                today_start = datetime.combine(today, datetime.min.time())
                wishes = BirthdayWish.query.filter(
                    BirthdayWish.sender_id == actual_sender_pk,
                    BirthdayWish.created_at >= today_start
                ).all()
                already_wished_ids = [w.receiver_id for w in wishes]

        return jsonify([
            {
                "id": e.id,
                "employee_id": e.employee_id,
                "first_name": e.first_name,
                "last_name": e.last_name,
                "user_id": e.user_id,
                "department": e.department,
                "designation": e.designation,
                "profile_image": get_profile_image_url(e)
            }
            for e in employees if e.id not in already_wished_ids
        ])
    except Exception as err:
        print("ERROR IN TODAY BIRTHDAYS:", str(err))
        return jsonify([]), 500


@employees_bp.route("/anniversaries/today", methods=["GET"])
def today_anniversaries():
    try:
        today = date.today()

        employees = Employee.query.filter(
            Employee.joining_date.isnot(None),
            extract("month", Employee.joining_date) == today.month,
            extract("day", Employee.joining_date) == today.day,
            extract("year", Employee.joining_date) < today.year,
            Employee.is_active != False
        ).all()

        return jsonify([
            {
                "id": e.id,
                "employee_id": e.employee_id,
                "first_name": e.first_name,
                "last_name": e.last_name,
                "user_id": e.user_id,
                "department": e.department,
                "designation": e.designation,
                "years": today.year - e.joining_date.year,
                "profile_image": get_profile_image_url(e)
            }
            for e in employees
            if (today.year - e.joining_date.year) >= 1
        ])
    except Exception as err:
        print("ERROR IN TODAY ANNIVERSARIES:", str(err))
        return jsonify([]), 500


@employees_bp.route("/team-overview", methods=["GET"])
@auth_required
def get_team_overview():
    cache_key = f"peoplehub:api:team_overview:v{_get_team_overview_cache_ver()}"
    cached = cache_get_json(cache_key)
    if cached is not None:
        return jsonify(cached), 200

    teams = Team.query.order_by(Team.name.asc()).all()
    all_active_employees = [e for e in get_all_employees_cached() if e.is_active != False]

    # Batch-fetch Users, Roles, and today's approved WFH/ShiftRequests to eliminate ~600 N+1 queries
    user_ids = list({e.user_id for e in all_active_employees if e.user_id})
    user_by_id = {
        u.id: u
        for u in (User.query.filter(User.id.in_(user_ids)).all() if user_ids else [])
    }
    role_name_by_id = {r.id: r.name for r in Role.query.all()}

    today = date.today()
    numeric_emp_ids = []
    for emp in all_active_employees:
        code = str(emp.employee_id or "").strip()
        if code.isdigit():
            numeric_emp_ids.append(int(code))
    numeric_emp_ids = list(set(numeric_emp_ids))

    wfh_by_emp_code = {}
    if numeric_emp_ids:
        reqs = ShiftRequest.query.filter(
            ShiftRequest.employee_id.in_(numeric_emp_ids),
            ShiftRequest.status == "Approved",
            ShiftRequest.from_date <= today,
            ShiftRequest.to_date >= today
        ).order_by(ShiftRequest.id.desc()).all()
        for req in reqs:
            key = str(req.employee_id)
            if key not in wfh_by_emp_code:
                wfh_by_emp_code[key] = req

    emps_by_team_id = {}
    for emp in all_active_employees:
        emps_by_team_id.setdefault(emp.team_id, []).append(emp)

    result = []
    for team in teams:
        employees = emps_by_team_id.get(team.id, [])
        employee_list = []

        for emp in employees:
            user = user_by_id.get(emp.user_id)
            role_name = role_name_by_id.get(user.role_id, "") if (user and user.role_id) else ""

            wfh_request = wfh_by_emp_code.get(str(emp.employee_id or "").strip())
            is_wfh = False
            if wfh_request:
                if wfh_request.requested_work_mode:
                    is_wfh = (wfh_request.requested_work_mode == "WFH")
                elif wfh_request.request_type == "WFH" or wfh_request.requested_shift == "WFH":
                    is_wfh = True
            else:
                is_wfh = (emp.work_mode == "WFH")

            employee_list.append({
                "id": emp.id,
                "name": f"{emp.first_name} {emp.last_name or ''}".strip(),
                "role": role_name,
                "designation": emp.designation,
                "reporting_manager": emp.reporting_manager,
                "salary": float(emp.salary or 0),
                "department": emp.department,
                "team_id": emp.team_id,
                "employee_id": emp.employee_id,
                "profile_image": get_profile_image_url(emp),
                "work_mode": emp.work_mode,
                "is_wfh": is_wfh
            })

        result.append({
            "team_id": team.id,
            "team_name": team.name,
            "member_count": len(employees),
            "total_salary": sum(float(emp.salary or 0) for emp in employees),
            "employees": employee_list
        })

    cache_set_json(cache_key, result, TEAM_OVERVIEW_CACHE_TTL)
    return jsonify(result), 200

@employees_bp.route("/my-team/<int:user_id>", methods=["GET"])
def get_my_team(user_id):
    user = User.query.get(user_id)
    manager = None
    if user:
        manager = Employee.query.filter(
            (Employee.user_id == user.id) |
            (Employee.email == user.company_email) |
            (Employee.email == user.email)
        ).first()
    is_admin = False
    if user:
        role_name = (user.role.name or "").lower() if user.role else ""
        access_level = (user.access_level or "").lower()
        combined = f"{role_name} {access_level}"
        if any(k in combined for k in ["admin", "hr", "human resource"]):
            is_admin = True

    all_employees = [e for e in get_all_employees_cached() if e.is_active != False]

    if is_admin:
        reporting_list = [e for e in all_employees if e.user_id != user_id]
    else:
        if not manager:
            return jsonify([])
        manager_full_name = f"{manager.first_name} {manager.last_name}".strip()
        reporting_list = get_all_reporting_employees_recursive(manager_full_name, all_employees)

    result = []
    for employee in reporting_list:
        update_leave_balance(employee)

        emp_full_name = f"{employee.first_name} {employee.last_name}".strip().lower()
        is_reporting_manager = False
        for other in all_employees:
            if not other.reporting_manager:
                continue
            o_mgr = other.reporting_manager.strip().lower()
            if (o_mgr == emp_full_name) or (len(o_mgr.split()) == 1 and emp_full_name.split()[0] == o_mgr) or (len(emp_full_name.split()) == 1 and o_mgr.split()[0] == emp_full_name):
                is_reporting_manager = True
                break

        result.append({
            "id": employee.id,
            "user_id": employee.user_id,
            "employee_id": employee.employee_id,
            "name": f"{employee.first_name} {employee.last_name}",
            "email": employee.email,
            "role": employee.designation or "Employee",
            "department": employee.department,
            "designation": employee.designation or "Employee",
            "salary": employee.salary,
            "reporting_manager": employee.reporting_manager,
    "reporting_manager_id": getattr(employee, "reporting_manager_id", None),
            "status": employee.status,
            "sick_leave": employee.sick_leave,
            "casual_leave": employee.casual_leave,
            "privilege_leave": employee.privilege_leave,
            "earned_leave": employee.privilege_leave,
            "is_reporting_manager": is_reporting_manager
        })

    return jsonify(result)


def is_manager_match(e_mgr, manager_name):
    if not e_mgr or not manager_name:
        return False
    e_mgr = " ".join(str(e_mgr).strip().lower().split())
    mgr = " ".join(str(manager_name).strip().lower().split())
    if e_mgr == mgr:
        return True
    e_words = e_mgr.split()
    m_words = mgr.split()
    if len(e_words) == 1 and m_words and m_words[0] == e_mgr:
        return True
    if len(m_words) == 1 and e_words and e_words[0] == mgr:
        return True
    return False


def get_all_reporting_employees_recursive(manager_name, all_employees, visited=None, manager_emp_id=None):
    if visited is None:
        visited = set()
    if manager_emp_id is None and manager_name:
        mgr_clean = " ".join(str(manager_name).strip().lower().split())
        matches = [
            e for e in all_employees
            if " ".join(f"{e.first_name or ''} {e.last_name or ''}".strip().lower().split()) == mgr_clean
            and e.employee_id
        ]
        if len(matches) == 1:
            manager_emp_id = str(matches[0].employee_id).strip()

    reports = []
    for emp in all_employees:
        if emp.id in visited:
            continue
        emp_mgr_id = (getattr(emp, "reporting_manager_id", None) or "").strip()
        if emp_mgr_id and manager_emp_id:
            matched = emp_mgr_id.lower() == str(manager_emp_id).strip().lower()
        else:
            matched = is_manager_match(emp.reporting_manager, manager_name)

        if matched:
            visited.add(emp.id)
            reports.append(emp)

    recursive_reports = list(reports)
    for r in reports:
        r_name = f"{r.first_name} {r.last_name}"
        sub = get_all_reporting_employees_recursive(
            r_name,
            all_employees,
            visited,
            manager_emp_id=str(r.employee_id).strip() if r.employee_id else None,
        )
        recursive_reports.extend(sub)
    return recursive_reports


@employees_bp.route("/team-attendance/<int:user_id>", methods=["GET"])
def get_team_attendance(user_id):
    """Return all employees reporting to this manager with today's attendance status."""
    try:
        user = User.query.get(user_id)
        manager = None
        if user:
            manager = Employee.query.filter(
                (Employee.user_id == user.id) |
                (Employee.email == user.company_email) |
                (Employee.email == user.email)
            ).first()
        if not manager:
            manager = Employee.query.filter_by(id=user_id).first()

        is_admin = False
        if user:
            role_name = (user.role.name or "").lower() if user.role else ""
            access_level = (user.access_level or "").lower()
            combined = f"{role_name} {access_level}"
            if any(k in combined for k in ["admin", "hr", "human resource"]):
                is_admin = True

        try:
            from models.attendance import get_ist_today
            today = get_ist_today()
        except Exception:
            today = date.today()
        all_employees = [e for e in get_all_employees_cached() if e.is_active != False]
        result = []

        if is_admin:
            reporting_list = [e for e in all_employees if e.user_id != user_id]
        else:
            if not manager:
                return jsonify([])
            manager_full_name = f"{manager.first_name} {manager.last_name}".strip()
            reporting_list = get_all_reporting_employees_recursive(manager_full_name, all_employees)
        # Get list of reporting employee IDs and user IDs for batch queries
        reporting_emp_ids = [str(e.employee_id) for e in reporting_list if e.employee_id]
        reporting_user_ids = [e.user_id for e in reporting_list if e.user_id is not None]

        # BATCH FETCH: Permissions
        permissions = LeaveRequest.query.filter(
            LeaveRequest.request_type == "Permission",
            LeaveRequest.status == "Approved",
            LeaveRequest.permission_date == today,
            LeaveRequest.employee_id.in_(reporting_emp_ids)
        ).all() if reporting_emp_ids else []

        permission_by_employee = {}
        for p in permissions:
            permission_by_employee[str(p.employee_id)] = p

        # BATCH FETCH: All attendance for reporting employees today
        attendances = Attendance.query.filter(
            Attendance.user_id.in_(reporting_user_ids),
            Attendance.attendance_date == today
        ).all() if reporting_user_ids else []
        attendance_by_user = {a.user_id: a for a in attendances}

        # BATCH FETCH: All leave requests for reporting employees today
        leave_requests_batch = LeaveRequest.query.filter(
            LeaveRequest.employee_id.in_(reporting_emp_ids),
            LeaveRequest.status == "Approved",
            LeaveRequest.request_type == "Leave",
            LeaveRequest.from_date <= today,
            LeaveRequest.to_date >= today
        ).order_by(LeaveRequest.created_at.desc()).all() if reporting_emp_ids else []

        leave_by_employee = {}
        for lr in leave_requests_batch:
            emp_key = str(lr.employee_id)
            if emp_key not in leave_by_employee:
                leave_by_employee[emp_key] = []
            leave_by_employee[emp_key].append(lr)

        # ShiftRequest.employee_id stores the numeric employee code (e.g. 842, 1919)
        numeric_shift_emp_ids = []
        for e in reporting_list:
            if e.employee_id is not None:
                try:
                    numeric_shift_emp_ids.append(int(e.employee_id))
                except (ValueError, TypeError):
                    pass  # skip non-numeric employee codes

        from models.shift_request import ShiftRequest
        shift_requests_batch = ShiftRequest.query.filter(
            ShiftRequest.employee_id.in_(numeric_shift_emp_ids),
            ShiftRequest.status == "Approved",
            ShiftRequest.from_date <= today,
            ShiftRequest.to_date >= today
        ).order_by(ShiftRequest.created_at.desc()).all() if numeric_shift_emp_ids else []

        # Keep all approved requests per employee (not just the latest) so
        # WFH-type and Shift-type requests active on the same day aren't
        # dropped when looked up below.
        shifts_by_employee = {}
        for sr in shift_requests_batch:
            emp_key = str(sr.employee_id)
            shifts_by_employee.setdefault(emp_key, []).append(sr)

        # Weekly Office Days Calculation for PM Mode:
        # Physical office days = dates this week where biometric card was punched/updated.
        # Web-only attendance (WFH) is strictly not counted as an office day.
        pm_office_days_count = {}
        try:
            week_start = today - timedelta(days=today.weekday())
            week_end = max(today, week_start + timedelta(days=6))
            pm_reporting_emps = [
                e for e in reporting_list
                if (getattr(e, "work_mode", "") or "").strip().upper() == "PM"
            ]

            # Fast lookup of employee STRICTLY by user_id
            # Attendance.user_id is foreign key referencing users.id (which equals employee.user_id).
            # It NEVER references employee.id (which is the employee table's primary key).
            emp_by_uid = {}
            for e in pm_reporting_emps:
                uid = e.user_id
                if uid is None and e.email:
                    u = User.query.filter(
                        (User.email == e.email) | (User.company_email == e.email)
                    ).first()
                    if u:
                        uid = u.id
                if uid is not None:
                    emp_by_uid[uid] = e

            # Approved WFH requests for PM employees during the current week
            pm_emp_codes = []
            for e in pm_reporting_emps:
                if e.employee_id is not None:
                    try:
                        pm_emp_codes.append(int(e.employee_id))
                    except (ValueError, TypeError):
                        pass
                if e.id is not None:
                    pm_emp_codes.append(e.id)

            wfh_dates_by_emp = {}
            if pm_emp_codes:
                from models.shift_request import ShiftRequest
                wfh_reqs = ShiftRequest.query.filter(
                    ShiftRequest.employee_id.in_(pm_emp_codes),
                    ShiftRequest.status == "Approved",
                    ShiftRequest.from_date <= week_end,
                    ShiftRequest.to_date >= week_start
                ).all()
                for w in wfh_reqs:
                    req_type = (w.request_type or "").strip().upper()
                    req_mode = (w.requested_work_mode or "").strip().upper()
                    if req_type == "WFH" or req_mode == "WFH":
                        w_from = w.from_date
                        w_to = w.to_date or w.from_date
                        if hasattr(w_from, "date") and callable(getattr(w_from, "date")):
                            w_from = w_from.date()
                        if hasattr(w_to, "date") and callable(getattr(w_to, "date")):
                            w_to = w_to.date()
                        if w_from and w_to:
                            cur_w = max(week_start, w_from)
                            end_w = min(week_end, w_to)
                            while cur_w <= end_w:
                                wfh_dates_by_emp.setdefault(str(w.employee_id), set()).add(cur_w)
                                cur_w += timedelta(days=1)

            # Attendance records for PM employees for the current week
            pm_week_attendances = Attendance.query.filter(
                Attendance.user_id.in_(list(emp_by_uid.keys())),
                Attendance.attendance_date >= week_start,
                Attendance.attendance_date <= week_end
            ).all() if emp_by_uid else []

            # Track valid office dates per employee (unique by employee id)
            pm_valid_dates_by_emp = {}

            for att in pm_week_attendances:
                emp_obj = emp_by_uid.get(att.user_id)
                if not emp_obj:
                    continue

                # Normalize att.attendance_date to date object
                att_dt = att.attendance_date
                if hasattr(att_dt, "date") and callable(getattr(att_dt, "date")):
                    att_dt = att_dt.date()
                elif isinstance(att_dt, str):
                    try:
                        att_dt = datetime.strptime(att_dt.strip().split()[0], "%Y-%m-%d").date()
                    except Exception:
                        pass

                c_in = att.card_check_in
                c_out = att.card_check_out
                c_hrs = 0.0
                try:
                    c_hrs = float(att.card_working_hours or 0.0)
                except Exception:
                    c_hrs = 0.0

                has_card_in = bool(c_in and str(c_in).strip() not in ("-", "—", "", "None"))
                has_card_out = bool(c_out and str(c_out).strip() not in ("-", "—", "", "None"))
                has_card_hrs = c_hrs > 0

                # Check if this date was an approved WFH date for this employee
                emp_code_str = str(emp_obj.employee_id) if emp_obj.employee_id else ""
                emp_id_str = str(emp_obj.id) if emp_obj.id else ""
                is_wfh_approved = (
                    att_dt in wfh_dates_by_emp.get(emp_code_str, set()) or
                    att_dt in wfh_dates_by_emp.get(emp_id_str, set())
                )

                # Approved WFH days cannot count as office days unless physical card punch exists with hours >= 4.0
                if is_wfh_approved:
                    if not (has_card_in and (c_hrs >= 4.0 or has_card_out)):
                        continue

                # Biometric presence check: any biometric card punch/update proves physical office presence
                if has_card_in or has_card_out or has_card_hrs:
                    pm_valid_dates_by_emp.setdefault(emp_obj.id, set()).add(att_dt)

            for emp_item in pm_reporting_emps:
                cnt = len(pm_valid_dates_by_emp.get(emp_item.id, set()))
                if emp_item.user_id is not None:
                    pm_office_days_count[emp_item.user_id] = cnt
                if emp_item.id is not None:
                    pm_office_days_count[emp_item.id] = cnt
                if emp_item.employee_id:
                    pm_office_days_count[str(emp_item.employee_id)] = cnt
        except Exception as pm_err:
            import traceback
            traceback.print_exc()
            print("PM weekly office calculation error:", pm_err)

        # Build manager lookup: manager_name -> list of employees who report to them
        manager_lookup = {}
        for emp in all_employees:
            if emp.reporting_manager:
                mgr_name = emp.reporting_manager.strip().lower()
                if mgr_name not in manager_lookup:
                    manager_lookup[mgr_name] = []
                manager_lookup[mgr_name].append(emp)

        for emp in reporting_list:

            # Get pre-fetched attendance (no query!)
            attendance = attendance_by_user.get(emp.user_id)

            # Check if Permission is active now
            emp_key = str(emp.employee_id) if emp.employee_id else ""
            emp_permission = permission_by_employee.get(emp_key) if emp_key else None
            has_permission_today = emp_permission is not None
            is_permission_active = False

            f_time = _parse_time(emp_permission.from_time) if has_permission_today else None
            t_time = _parse_time(emp_permission.to_time) if has_permission_today else None

            if has_permission_today and f_time and t_time:
                now_ist_time = datetime.now(ZoneInfo("Asia/Kolkata")).time()
                if f_time <= now_ist_time <= t_time:
                    is_permission_active = True

            permission_from = f_time.strftime("%I:%M %p") if f_time else None
            permission_to = t_time.strftime("%I:%M %p") if t_time else None

            permission_hours = 0.0
            if has_permission_today and f_time and t_time:
                f_sec = f_time.hour * 3600 + f_time.minute * 60 + f_time.second
                t_sec = t_time.hour * 3600 + t_time.minute * 60 + t_time.second
                permission_hours = max(t_sec - f_sec, 0) / 3600.0

            # Latest leave request takes precedence for boolean flag
            emp_leaves = leave_by_employee.get(emp_key, []) if emp_key else []
            on_leave = len(emp_leaves) > 0
            
            leave_details = [
                {
                    "leave_type": l.leave_type,
                    "reason": l.reason,
                    "status": l.status,
                    "total_days": l.total_days
                }
                for l in emp_leaves
            ]

            # Pre-fetched approved shift/WFH requests for today (no query!)
            # shifts_by_employee is keyed by str(employee_id numeric code)
            emp_requests_today = shifts_by_employee.get(emp_key, []) if emp_key else []

            # The latest request takes precedence
            latest_request = emp_requests_today[0] if emp_requests_today else None

            wfh_today = next((r for r in emp_requests_today if r.request_type == "WFH"), None)
            shift_change_today = next((r for r in emp_requests_today if r.request_type == "Shift"), None)

            if attendance:
                # Web Entry: only show from web columns, do not fallback
                check_in = attendance.check_in.strftime("%I:%M %p") if attendance.check_in else None
                check_out = attendance.check_out.strftime("%I:%M %p") if attendance.check_out else None
                working_hours = attendance.total_hours or 0.0
                
                # Calculate gross_hours and handle status
                eff_in = attendance.check_in
                eff_out = attendance.check_out
                now_ist = datetime.now(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
                if eff_in and eff_out:
                    gross_sec = (eff_out - eff_in).total_seconds()
                    gross_hours = max(gross_sec, 0) / 3600
                elif eff_in:
                    gross_sec = (now_ist - eff_in).total_seconds()
                    gross_hours = max(gross_sec, 0) / 3600
                else:
                    gross_hours = 0.0
                gross_hours = int(gross_hours * 100) / 100

                att_status = attendance.status
                if not att_status or att_status in ("Checked Out", "Check In", "Absent"):
                    is_weekend = today.weekday() >= 5
                    req_hours = 8.0 if is_weekend else 9.0
                    if gross_hours < 4.0:
                        att_status = "Absent"
                    elif gross_hours < req_hours:
                        att_status = "Half Day"
                    else:
                        att_status = "Present"

                # Override for active check-in
                if attendance.check_in and not attendance.check_out:
                    att_status = "Check In"

                if attendance.check_in and not attendance.check_out:
                    paused_secs = (attendance.paused_minutes or 0) * 60
                    if attendance.is_paused and attendance.paused_start:
                        elapsed = (attendance.paused_start - attendance.check_in).total_seconds()
                    else:
                        elapsed = (now_ist - attendance.check_in).total_seconds()
                    break_secs = (attendance.total_break_minutes or 0) * 60
                    hours_decimal = max(elapsed - break_secs - paused_secs, 0) / 3600
                    working_hours = int(hours_decimal * 100) / 100

                # Add permission hours if checked in via web or card or present
                if attendance and (attendance.check_in or attendance.card_check_in or (attendance.status and attendance.status in ("Present", "Checked Out", "Half Day"))) and permission_hours > 0:
                    working_hours += permission_hours
                    working_hours = int(working_hours * 100) / 100
                    gross_hours += permission_hours
                    gross_hours = int(gross_hours * 100) / 100
            elif on_leave:
                att_status = "On Leave"
                check_in = None
                check_out = None
                working_hours = 0.0
                gross_hours = 0.0
            else:
                att_status = "Absent"
                check_in = None
                check_out = None
                working_hours = 0.0
                gross_hours = 0.0

            # Check if this employee is a reporting manager using pre-built lookup
            emp_full_name = f"{emp.first_name} {emp.last_name}".strip().lower()
            is_reporting_manager = False
            report_count = 0
            if emp_full_name in manager_lookup:
                is_reporting_manager = True
                report_count = len(manager_lookup[emp_full_name])

            result.append({
                "id": emp.id,
                "user_id": emp.user_id,
                "name": f"{emp.first_name} {emp.last_name}",
                "employee_id": emp.employee_id,
                "email": emp.email,
                "role": emp.designation or "Employee",
                "designation": emp.designation or "Employee",
                "department": emp.department,
                "profile_image": get_profile_image_url(emp),
                "attendance_status": att_status,
                "check_in": check_in,
                "check_out": check_out,
                "check_in_ip": attendance.check_in_ip if attendance else None,
                "check_out_ip": attendance.check_out_ip if attendance else None,
                "leave_details": leave_details,
                "working_hours": working_hours,
                "gross_hours": gross_hours,
                "card_check_in": attendance.card_check_in.strftime("%I:%M %p") if (attendance and attendance.card_check_in) else None,
                "card_check_out": attendance.card_check_out.strftime("%I:%M %p") if (attendance and attendance.card_check_out) else None,
                "card_working_hours": attendance.card_working_hours if (attendance and attendance.card_working_hours) else 0.0,
                "lunch_minutes": attendance.lunch_minutes if attendance else 0,
                "tea_minutes": attendance.tea_minutes if attendance else 0,
                "is_paused": attendance.is_paused if attendance else False,
                "paused_minutes": attendance.paused_minutes if attendance else 0,
                "shift": (
                    shift_change_today.requested_shift
                    if shift_change_today
                    else (
                        attendance.shift_timing
                        if (attendance and attendance.shift_timing)
                        else emp.shift_timing or "General Shift"
                    )
                ),
                "work_mode": (
                    latest_request.requested_work_mode
                    if (latest_request and latest_request.requested_work_mode)
                    else (
                        emp.work_mode or "Office"
                    )
                ),
                "manager_status": attendance.manager_status if (attendance and attendance.manager_status) else "Pending",
                "is_wfh": (
                    (latest_request.request_type == "WFH") if latest_request
                    else ((emp.work_mode or "Office") == "WFH")
                ),
                "is_permanent_wfh": (emp.work_mode == "WFH"),
                "is_shift_changed": bool(shift_change_today),
                "is_reporting_manager": is_reporting_manager,
                "report_count": report_count,
                "reporting_manager": emp.reporting_manager,
                "is_permission": is_permission_active,
                "permission_from": permission_from,
                "permission_to": permission_to,
                "permission_hours": permission_hours,
                "is_pm_mode": (emp.work_mode or "").strip().upper() == "PM",
                "pm_weekly_office_days": pm_office_days_count.get(
                    emp.user_id,
                    pm_office_days_count.get(emp.id, pm_office_days_count.get(str(emp.employee_id), 0))
                ),
                "pm_weekly_office_target": 3,
            })

        return jsonify(result)

    except Exception as e:
        import traceback
        tb_str = traceback.format_exc()
        print("TEAM ATTENDANCE ERROR:", tb_str)
        return jsonify({"error": str(e), "traceback": tb_str}), 500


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



@employees_bp.route(
    "/reporting-employees/<int:user_id>",
    methods=["GET"]
)
def get_reporting_employees(user_id):

    try:

        user = User.query.get(user_id)
        manager = None
        if user:
            manager = Employee.query.filter(
                (Employee.user_id == user.id) |
                (Employee.email == user.company_email) |
                (Employee.email == user.email)
            ).first()
        if not manager:
            manager = Employee.query.filter_by(id=user_id).first()

        if not manager:
            return jsonify([])

        manager_name = (
            f"{manager.first_name} {manager.last_name}"
        ).strip().lower()


        target_date = get_last_working_day()

        all_employees = [e for e in Employee.query.filter(Employee.is_active != False).all()]

        def _get_last_msg(history_list, role_name):
            if not isinstance(history_list, list):
                return None
            for item in reversed(history_list):
                if isinstance(item, dict) and item.get("sender_role") == role_name:
                    return item.get("comment")
            return None

        user = User.query.get(user_id)
        is_admin = False
        if user:
            role_name = (user.role.name or "").lower() if user.role else ""
            access_level = (user.access_level or "").lower()
            if "admin" in role_name or "admin" in access_level:
                is_admin = True

        result = []

        if is_admin:
            reporting_list = [e for e in all_employees if e.user_id != user_id]
        else:
            if not manager:
                return jsonify([])
            manager_full_name = f"{manager.first_name} {manager.last_name}".strip()
            reporting_list = get_all_reporting_employees_recursive(manager_full_name, all_employees)

        has_any_updates = False
        today_date = date.today()

        # Find any non-working days (weekends/holidays) between target_date and today_date
        non_working_dates = []
        chk_d = target_date + timedelta(days=1)
        while chk_d < today_date:
            non_working_dates.append(chk_d)
            chk_d += timedelta(days=1)

        def serialize_attendance(employee, date_to_check, is_one_day_wages=False):
            nonlocal has_any_updates
            attendance = Attendance.query.filter_by(
                user_id=employee.user_id,
                attendance_date=date_to_check
            ).first()

            from models.leave import LeaveRequest
            from sqlalchemy import or_ as sql_or
            day_leaves = LeaveRequest.query.filter(
                LeaveRequest.employee_id == employee.employee_id,
                LeaveRequest.status == "Approved",
                LeaveRequest.from_date <= date_to_check,
                LeaveRequest.to_date >= date_to_check
            ).all()

            leave = day_leaves[0] if day_leaves else None
            total_leave_days = sum(l.total_days or 0.0 for l in day_leaves)
            is_full_day_leave = (total_leave_days >= 1.0)

            status = "Absent"
            employee_category = "absent"
            total_hours = attendance.total_hours if attendance else 0.0

            if is_full_day_leave:
                status = "Leave"
                employee_category = "leave"
                if attendance and attendance.status != "Leave":
                    attendance.status = "Leave"
                    has_any_updates = True
            elif attendance:
                status = attendance.status

                if status in ("Present", "Half Day"):
                    employee_category = "present"
                elif status == "Leave":
                    employee_category = "leave"
                else:
                    employee_category = "absent"
            elif leave:
                status = "Leave"
                employee_category = "leave"

            # For LEAVE employees (no attendance row yet), include leave info
            leave_type_val = None
            if attendance and attendance.leave_type:
                leave_type_val = attendance.leave_type
            elif leave:
                leave_type_val = leave.leave_type

            yesterday_permissions = LeaveRequest.query.filter(
                LeaveRequest.request_type == "Permission",
                LeaveRequest.status == "Approved",
                LeaveRequest.permission_date == date_to_check,
                LeaveRequest.employee_id == employee.employee_id
            ).all()

            permission_time_val = None
            permission_hours = 0.0
            perm_labels = []
            
            for yp in yesterday_permissions:
                f_time = _parse_time(yp.from_time)
                t_time = _parse_time(yp.to_time)
                if f_time and t_time:
                    perm_labels.append(f"{f_time.strftime('%I:%M %p')} - {t_time.strftime('%I:%M %p')}")
                    f_sec = f_time.hour * 3600 + f_time.minute * 60 + getattr(f_time, 'second', 0)
                    t_sec = t_time.hour * 3600 + t_time.minute * 60 + getattr(t_time, 'second', 0)
                    permission_hours += max(t_sec - f_sec, 0) / 3600.0
            
            if perm_labels:
                permission_time_val = ", ".join(perm_labels)

            gross_hours = 0.0
            if attendance:
                eff_in = attendance.check_in
                eff_out = attendance.check_out
                if eff_in and eff_out:
                    gross_sec = (eff_out - eff_in).total_seconds()
                    gross_hours = max(gross_sec, 0) / 3600
                elif eff_in and date_to_check == date.today():
                    from utils.compat import get_ist_now
                    now = get_ist_now()
                    gross_sec = (now - eff_in).total_seconds()
                    gross_hours = max(gross_sec, 0) / 3600
            gross_hours = int(gross_hours * 100) / 100
            working_hours_val = 0.0
            if False:
                working_hours_val = 0.0
            elif attendance:
                total_h = attendance.total_hours
                if total_h is not None:
                    working_hours_val = float(total_h)
                
                if attendance.check_in and permission_hours > 0:
                    working_hours_val += permission_hours
            working_hours_val = int(working_hours_val * 100) / 100
            
            # Calculate Highlights
            is_weekend = date_to_check.weekday() >= 5
            highlight_short_hours = False
            if working_hours_val > 0:
                is_half_day_leave = leave and leave.total_days == 0.5
                if is_half_day_leave:
                    if working_hours_val < 4.0:
                        highlight_short_hours = True
                else:
                    if is_weekend and working_hours_val < 7.0:
                        highlight_short_hours = True
                    elif not is_weekend and working_hours_val < 8.0:
                        highlight_short_hours = True

            hist = (attendance.clarification_history if (attendance and isinstance(attendance.clarification_history, list)) else [])

            # Check if there is an approved or pending one day wages request for this date (pick latest)
            from models.shift_request import ShiftRequest
            import re
            wages_candidates = ShiftRequest.query.filter(
                ShiftRequest.employee_id == employee.employee_id,
                ShiftRequest.request_type == "One Day Wages",
                ShiftRequest.from_date <= date_to_check,
                ShiftRequest.to_date >= date_to_check
            ).order_by(ShiftRequest.id.desc()).all()

            wages_req = None
            is_ot_wage = False
            for w in wages_candidates:
                is_ot = "Overtime Compensation" in (w.reason or "") or "Day(s) ODW" in (w.requested_shift or "")
                if is_ot:
                    ot_dates = set(re.findall(r'\b\d{4}-\d{2}-\d{2}\b', w.reason or ''))
                    if str(date_to_check) in ot_dates:
                        wages_req = w
                        is_ot_wage = True
                        break
                else:
                    wages_req = w
                    is_ot_wage = False
                    break

            wages_status = wages_req.status if wages_req else None
            wages_type = "overtime" if is_ot_wage else ("standard" if wages_req else None)
            is_one_day_wages_final = (wages_req is not None and wages_req.status == "Approved")

            # Effective Work Mode check (PM mode support)
            effective_work_mode = (employee.work_mode or "Office").strip()
            att_work_mode = getattr(attendance, "work_mode", None)
            if att_work_mode:
                effective_work_mode = att_work_mode.strip()

            # is_pm_mode: True if EITHER the employee's base work_mode is PM
            # OR the attendance record's work_mode is PM.
            # We always use employee.work_mode as the source of truth for PM rules
            # so that a missing/null attendance.work_mode cannot bypass PM biometric requirements.
            is_employee_pm_mode = bool(employee and (employee.work_mode or "").strip().upper() == "PM")
            is_pm_mode = effective_work_mode.upper() == "PM" or is_employee_pm_mode
            pm_card_checkin_late = False
            pm_card_hours_short = False
            pm_web_hours_short = False
            pm_rule_failed = False
            effective_pm_card_hours = 0.0
            effective_pm_web_hours = 0.0
            pm_req_web_hours = 9.0

            if is_pm_mode and status in ("Present", "Half Day"):
                # 1. Biometric check-in before or at 10:30 AM
                if not attendance or not attendance.card_check_in:
                    pm_card_checkin_late = True
                else:
                    try:
                        c_in = attendance.card_check_in
                        if hasattr(c_in, "time"):
                            card_in_time = c_in.time()
                        elif isinstance(c_in, str):
                            card_in_time = datetime.strptime(c_in.split()[-1], "%H:%M:%S").time()
                        else:
                            card_in_time = None
                        
                        if card_in_time and (card_in_time.hour > 10 or (card_in_time.hour == 10 and card_in_time.minute > 30)):
                            pm_card_checkin_late = True
                    except Exception as err:
                        print("Error parsing card_check_in time:", err)
                        pm_card_checkin_late = True

                # 2. Biometric total hours: >= 6.0 for full day, or >= 4.0 if on half-day leave
                card_hours = (attendance.card_working_hours or 0.0) if attendance else 0.0
                effective_pm_card_hours = card_hours + (permission_hours if not att_work_mode or att_work_mode.upper() != "WFH" else 0.0)
                is_half_day_leave = bool(leave and (leave.total_days or 0) <= 0.5)
                pm_req_card_hours = 4.0 if is_half_day_leave else 6.0
                if effective_pm_card_hours < pm_req_card_hours:
                    pm_card_hours_short = True

                # 3. Website check-in / working hours >= 8h weekend or 9h weekday (or >= 4h if half day leave)
                effective_pm_web_hours = working_hours_val
                is_weekend = date_to_check.weekday() >= 5
                pm_req_web_hours = 4.0 if is_half_day_leave else (8.0 if is_weekend else 9.0)
                if effective_pm_web_hours < pm_req_web_hours:
                    pm_web_hours_short = True

                if pm_card_hours_short and (attendance.card_check_in or (attendance.card_working_hours or 0) > 0):
                    status = "Half Day"
                    if attendance and attendance.status != "Half Day":
                        attendance.status = "Half Day"
                        has_any_updates = True

                if pm_card_checkin_late or pm_card_hours_short or pm_web_hours_short:
                    pm_rule_failed = True

            # AUTO-APPROVE LOGIC
            should_auto_approve = False
            if is_full_day_leave:
                # Employee has approved full-day leave (1 full day OR both First Half + Second Half approved)
                # Biometric is NOT expected on an approved full day leave -> Auto-approve!
                should_auto_approve = True
            elif is_pm_mode:
                # PM Mode Auto-Approve strictly requires ALL of:
                # 1. No PM rule failed (no late biometric, no short card hours, no short web hours)
                # 2. Biometric Card check-in must exist (card_check_in is NOT empty)
                # 3. Effective card working hours >= 6.0
                # 4. Web/portal working hours >= required (9h weekday / 8h weekend)
                # If biometric card entry is empty for a PM employee -> NEVER auto-approve.
                has_card_punch = bool(attendance and attendance.card_check_in)
                if (
                    not pm_rule_failed
                    and has_card_punch
                    and effective_pm_card_hours >= 6.0
                    and effective_pm_web_hours >= pm_req_web_hours
                ):
                    should_auto_approve = True
                else:
                    # Missing biometric or any PM rule violation -> block auto-approve
                    should_auto_approve = False
            else:
                # Standard mode auto-approve (only for non-PM employees)
                if status == "Leave" and leave and leave.status == "Approved":
                    should_auto_approve = True
                elif status == "Present" and not highlight_short_hours:
                    should_auto_approve = True
                elif status == "Half Day" and not highlight_short_hours and leave and leave.status == "Approved" and leave.total_days == 0.5:
                    should_auto_approve = True

            if should_auto_approve:
                if attendance and (attendance.manager_status or "").strip().lower() in ("pending", ""):
                    attendance.manager_status = "Approved"
                    has_any_updates = True
                return None

            return {
                "summary_date":
                    date_to_check.strftime("%Y-%m-%d"),

                "summary_date_formatted":
                    date_to_check.strftime("%A, %d %b %Y"),

                "employee_id":
                    employee.id,

                "employee_code":
                    employee.employee_id,

                "employee_name":
                    f"{employee.first_name} {employee.last_name}",

                "designation":
                    employee.designation,

                "department":
                    employee.department or "General",

                "work_mode":
                    effective_work_mode,

                "is_pm_mode":
                    is_pm_mode,

                "pm_rule_failed":
                    pm_rule_failed,

                "pm_card_checkin_late":
                    pm_card_checkin_late,

                "pm_card_hours_short":
                    pm_card_hours_short,

                "pm_web_hours_short":
                    pm_web_hours_short,

                "profile_image":
                    get_profile_image_url(employee),

                "status":
                    status,

                "employee_category":
                    employee_category,

                "check_in":
                    (attendance.check_in.strftime("%I:%M %p") if (attendance and attendance.check_in) else None),

                "check_out":
                    (attendance.check_out.strftime("%I:%M %p") if (attendance and attendance.check_out) else None),

                "regularization_check_in":
                    attendance.regularization_check_in.strftime("%I:%M %p")
                    if (attendance and attendance.regularization_check_in)
                    else None,

                "regularization_check_out":
                    attendance.regularization_check_out.strftime("%I:%M %p")
                    if (attendance and attendance.regularization_check_out)
                    else None,

                "working_hours":
                    working_hours_val,

                "gross_hours":
                    gross_hours,

                "added_minutes":
                    attendance.added_minutes if attendance else 0,

                "has_permission":
                    bool(yesterday_permissions),

                "permission_label":
                    "Approved" if yesterday_permissions else "",

                "highlight_short_hours": highlight_short_hours,

                "permission_time":
                    permission_time_val,

                "permission_hours":
                    permission_hours,

                "card_check_in":
                    attendance.card_check_in.strftime("%I:%M %p")
                    if attendance and attendance.card_check_in
                    else "-",

                "card_check_out":
                    attendance.card_check_out.strftime("%I:%M %p")
                    if attendance and attendance.card_check_out
                    else "-",

                "card_working_hours":
                    attendance.card_working_hours
                    if attendance and attendance.card_working_hours is not None
                    else 0.0,

                "rejection_reason":
                    _get_last_msg(hist, "manager"),

                "lunch_minutes":
                    attendance.lunch_minutes
                    if (attendance and attendance.lunch_minutes is not None)
                    else 0,

                "tea_minutes":
                    attendance.tea_minutes
                    if (attendance and attendance.tea_minutes is not None)
                    else 0,

                "total_break_minutes":
                    (attendance.lunch_minutes or 0) + (attendance.tea_minutes or 0)
                    if attendance
                    else 0,

                "manager_status":
                    attendance.manager_status
                    if (attendance and attendance.manager_status)
                    else "Pending",

                "decision":
                    attendance.manager_status
                    if (attendance and attendance.manager_status)
                    else "Pending",

                "is_regularization":
                    bool(attendance.is_regularization)
                    if attendance
                    else False,

                "is_lop":
                    bool(attendance.is_lop)
                    if attendance
                    else False,

                "leave_type":
                    leave_type_val,

                "clarification_comment":
                    _get_last_msg(hist, "manager"),

                "employee_reply":
                    _get_last_msg(hist, "employee"),

                "clarification_history":
                    hist,

                "is_one_day_wages":
                    is_one_day_wages_final,

                "wages_status":
                    wages_status,

                "wages_type":
                    wages_type,

                "leave_details": [
                    {
                        "leave_type": l.leave_type,
                        "reason": l.reason,
                        "status": l.status,
                        "total_days": l.total_days
                    }
                    for l in day_leaves
                ]
            }

        for employee in reporting_list:
            # 1. Regular check for last working day
            regular_data = serialize_attendance(employee, target_date, is_one_day_wages=False)
            if regular_data:
                result.append(regular_data)

            # 2. Check for non-working days (weekends/holidays)
            for w_date in non_working_dates:
                w_attendance = Attendance.query.filter_by(
                    user_id=employee.user_id,
                    attendance_date=w_date
                ).first()

                from models.shift_request import ShiftRequest
                wages_req = ShiftRequest.query.filter(
                    ShiftRequest.employee_id == employee.employee_id,
                    ShiftRequest.request_type == "One Day Wages",
                    ShiftRequest.from_date <= w_date,
                    ShiftRequest.to_date >= w_date,
                    ~ShiftRequest.requested_shift.ilike("%ODW%"),
                    ~ShiftRequest.requested_shift.ilike("%WAGES%"),
                ).first()

                # Only include non-working day (Sat/Sun/Holiday) if the employee actually checked in (web or card)
                # or has a specific non-overtime One Day Wages request for that day
                has_worked_non_working = bool(
                    w_attendance and (w_attendance.check_in is not None or w_attendance.card_check_in is not None)
                )
                if has_worked_non_working or (wages_req and w_attendance):
                    weekend_data = serialize_attendance(employee, w_date, is_one_day_wages=True)
                    if weekend_data:
                        result.append(weekend_data)

        if has_any_updates:
            try:
                db.session.commit()
            except Exception as commit_err:
                db.session.rollback()
                print("Error committing copied attendance entries:", commit_err)

        result = sorted(result, key=lambda x: (x.get("employee_name") or "").lower())



        return jsonify(result)

    except Exception as e:
        import traceback
        traceback.print_exc()
        print("Reporting Employees Error:", str(e))
        return jsonify({
            "error": str(e)
        }), 500
    
@employees_bp.route(

    "/peers-attendance/<int:user_id>",
    methods=["GET"]
)
def get_peers_attendance(user_id):
    """Return all employees reporting to the same manager as this user with today's attendance status."""
    try:
        user_emp = Employee.query.filter_by(user_id=user_id).first()
        if not user_emp or not user_emp.reporting_manager:
            return jsonify([])

        manager_name = user_emp.reporting_manager.strip().lower()
        today = date.today()
        
        # Get all employees with same reporting manager
        peers = Employee.query.filter(
            Employee.user_id != user_id
        ).all()
        
        peers = [p for p in peers if p.reporting_manager and p.reporting_manager.strip().lower() == manager_name]

        # Extract peer IDs for batch fetching
        peer_user_ids = [p.user_id for p in peers]
        peer_employee_ids = [str(p.id) for p in peers]

        # Batch fetch attendances
        attendances = Attendance.query.filter(
            Attendance.user_id.in_(peer_user_ids),
            Attendance.attendance_date == today
        ).all()
        attendance_by_user = {a.user_id: a for a in attendances}

        # Batch fetch approved leaves
        from models.leave import LeaveRequest
        leaves = LeaveRequest.query.filter(
            LeaveRequest.employee_id.in_(peer_employee_ids),
            LeaveRequest.status == "Approved",
            LeaveRequest.from_date <= today,
            LeaveRequest.to_date >= today
        ).all()
        leave_by_employee = {str(l.employee_id): l for l in leaves}

        result = []
        for peer in peers:
            # Pre-fetched attendance/leave (no query!)
            attendance = attendance_by_user.get(peer.user_id)
            leave = (
                leave_by_employee.get(str(peer.id)) or
                leave_by_employee.get(peer.employee_id) or
                leave_by_employee.get(str(peer.employee_id))
            )

            status = "Absent"
            if attendance:
                if attendance.check_in or attendance.card_check_in:
                    if attendance.check_in and not attendance.check_out:
                        status = "Checked In"
                    elif attendance.check_out or attendance.card_check_out:
                        is_today = (attendance.attendance_date == today)
                        if is_today and attendance.card_check_out and not attendance.check_out:
                            punch_out_hour = attendance.card_check_out.hour
                            working_hrs = attendance.card_working_hours or 0.0
                            if punch_out_hour >= 15 or working_hrs >= 4.0:
                                status = "Checked Out"
                            else:
                                status = "Checked In"
                        else:
                            status = "Checked Out"
                    else:
                        status = "Checked In"
                else:
                    status = "Absent"
            elif leave:
                status = "Leave"

            result.append({
                "employee_id": peer.id,
                "user_id": peer.user_id,
                "first_name": peer.first_name,
                "last_name": peer.last_name,
                "role": peer.designation,
                "profile_image": get_profile_image_url(peer),
                "status": status,
                "check_in": attendance.check_in.strftime("%I:%M %p") if attendance and attendance.check_in else "-",
                "check_out": attendance.check_out.strftime("%I:%M %p") if attendance and attendance.check_out else "-"
            })

        return jsonify(result)
    except Exception as e:
        print("PEERS ATTENDANCE ERROR:", str(e))
        return jsonify({"error": str(e)}), 500

@employees_bp.route(
    "/by-team/<int:team_id>",
    methods=["GET"]
)
def get_team_attendance_by_id(team_id):
    """Return all employees belonging to a specific team_id with today's attendance status."""
    CACHE_TTL = 30  # seconds

    # Try Redis cache first
    r = _get_redis()
    cache_key = f"team_attendance:{team_id}:{date.today()}"
    if r:
        try:
            cached = r.get(cache_key)
            if cached:
                return jsonify(json.loads(cached))
        except Exception:
            pass

    try:
        from models.user import User
        # Find all users in this team
        users_in_team = User.query.filter_by(team_id=team_id).all()
        user_ids = [u.id for u in users_in_team]

        if not user_ids:
            return jsonify([])

        today = date.today()

        # Get all employee records for these users (excluding inactive)
        team_employees = Employee.query.filter(
            Employee.user_id.in_(user_ids),
            Employee.is_active != False
        ).all()
        # Batch fetch attendance for all team users today
        attendances = Attendance.query.filter(
            Attendance.user_id.in_(user_ids),
            Attendance.attendance_date == today
        ).all()
        attendance_by_user = {a.user_id: a for a in attendances}
        employee_ids = [str(emp.employee_id) for emp in team_employees if emp.employee_id]

        # Batch fetch approved leaves for all team employees today
        from models.leave import LeaveRequest
        leaves = LeaveRequest.query.filter(
            LeaveRequest.employee_id.in_(employee_ids),
            LeaveRequest.status.in_(["Approved", "Pending"]),
            LeaveRequest.from_date <= today,
            LeaveRequest.to_date >= today
        ).all()
        leave_by_employee = {str(l.employee_id): l for l in leaves}

        # Batch fetch ALL approved shift requests (Shift, WFH, Office) for TEAM employees today
        # Latest request (by created_at) takes precedence
        from models.shift_request import ShiftRequest
        all_shift_requests = ShiftRequest.query.filter(
            ShiftRequest.employee_id.in_(employee_ids),
            ShiftRequest.status == "Approved",
            ShiftRequest.from_date <= today,
            ShiftRequest.to_date >= today
        ).all()

        # Group by employee and keep only the latest request per employee
        latest_by_employee = {}
        for sr in all_shift_requests:
            emp_id = str(sr.employee_id)
            if emp_id not in latest_by_employee or sr.created_at > latest_by_employee[emp_id].created_at:
                latest_by_employee[emp_id] = sr

        # Also maintain separate dicts for backwards compatibility
        shift_by_employee = {emp_id: sr for emp_id, sr in latest_by_employee.items() if sr.request_type == "Shift"}
        wfh_by_employee = {emp_id: sr for emp_id, sr in latest_by_employee.items() if sr.request_type == "WFH"}
        office_by_employee = {emp_id: sr for emp_id, sr in latest_by_employee.items() if sr.request_type == "Office"}

        # Batch fetch approved permissions for all team employees today
        permissions = LeaveRequest.query.filter(
            LeaveRequest.employee_id.in_(employee_ids),
            LeaveRequest.status == "Approved",
            LeaveRequest.request_type == "Permission",
            LeaveRequest.permission_date == today
        ).all()
        permission_by_employee = {}
        for p in permissions:
            permission_by_employee[str(p.employee_id)] = p

        result = []
        for emp in team_employees:
            attendance = attendance_by_user.get(emp.user_id)
            emp_key = str(emp.employee_id) if emp.employee_id else ""
            leave = leave_by_employee.get(emp_key) if emp_key else None

            # Check if this employee has an approved shift request for today
            emp_shift_request = shift_by_employee.get(emp_key) if emp_key else None
            is_shift_changed = emp_shift_request is not None
            approved_shift = emp_shift_request.requested_shift if is_shift_changed else None

            # Check if WFH - use latest request if available
            emp_latest_request = latest_by_employee.get(emp_key) if emp_key else None
            is_permanent_wfh = (emp.work_mode == "WFH")

            # Latest request takes precedence; if no request, fall back to permanent WFH
            if emp_latest_request:
                if emp_latest_request.request_type == "WFH":
                    is_wfh = True
                elif emp_latest_request.request_type == "Office":
                    is_wfh = False
                elif emp_latest_request.requested_work_mode == "WFH":
                    is_wfh = True
                else:
                    is_wfh = is_permanent_wfh
            else:
                is_wfh = is_permanent_wfh

            # Check if Permission is active now
            emp_permission = permission_by_employee.get(emp_key) if emp_key else None
            has_permission_today = emp_permission is not None
            is_permission_active = False

            f_time = _parse_time(emp_permission.from_time) if has_permission_today else None
            t_time = _parse_time(emp_permission.to_time) if has_permission_today else None

            if has_permission_today and f_time and t_time:
                now_ist_time = datetime.now(ZoneInfo("Asia/Kolkata")).time()
                if f_time <= now_ist_time <= t_time:
                    is_permission_active = True

            permission_from = f_time.strftime("%I:%M %p") if f_time else None
            permission_to = t_time.strftime("%I:%M %p") if t_time else None

            # Calculate working and total hours
            working_hours = 0.0
            total_hours = 0.0
            if attendance:
                if attendance.check_out:
                    working_hours = attendance.total_hours or 0.0
                    break_mins = attendance.total_break_minutes or 0.0
                    gap_mins = attendance.total_gap_minutes or 0.0
                    total_hours = working_hours + (break_mins + gap_mins) / 60
                else:
                    # Still checked in
                    now_ist = datetime.now(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
                    if attendance.check_in:
                        elapsed = (now_ist - attendance.check_in).total_seconds()
                        break_secs = (attendance.total_break_minutes or 0) * 60
                        working_hours = max(elapsed - break_secs, 0) / 3600
                        total_hours = elapsed / 3600
                    else:
                        working_hours = 0.0
                        total_hours = 0.0

            permission_hours = 0.0
            if has_permission_today and f_time and t_time:
                f_sec = f_time.hour * 3600 + f_time.minute * 60 + f_time.second
                t_sec = t_time.hour * 3600 + t_time.minute * 60 + t_time.second
                permission_hours = max(t_sec - f_sec, 0) / 3600.0

            if attendance and (attendance.check_in or attendance.card_check_in or (attendance.status and attendance.status in ("Present", "Checked Out", "Half Day"))) and permission_hours > 0:
                working_hours = working_hours + permission_hours
                total_hours = total_hours + permission_hours

            working_hours = int(working_hours * 100) / 100
            total_hours = int(total_hours * 100) / 100

            is_half_day_leave = leave and leave.total_days is not None and float(leave.total_days) <= 0.5

            status = "Absent"
            has_check_in = bool(attendance and (attendance.check_in or attendance.card_check_in))
            has_check_out = bool(attendance and (attendance.check_out or attendance.card_check_out))
            if has_check_in or (attendance and attendance.status in ("Present", "Checked Out", "Half Day", "Checked In")):
                if has_check_out:
                    if is_half_day_leave:
                        status = "Leave"
                    else:
                        status = "Checked Out"
                elif has_check_in or (attendance and attendance.status in ("Present", "Checked In")):
                    status = "Checked In"
            elif leave:
                status = "Leave"

            leave_duration = None
            if leave:
                leave_duration = "Full Day"
                if leave.total_days and float(leave.total_days) <= 0.5:
                    if leave.reason and " (First Half)" in leave.reason:
                        leave_duration = "First Half"
                    elif leave.reason and " (Second Half)" in leave.reason:
                        leave_duration = "Second Half"
                    else:
                        leave_duration = "First Half"

            result.append({
                "id": emp.id,
                "employee_id": emp.employee_id,
                "user_id": emp.user_id,
                "first_name": emp.first_name,
                "last_name": emp.last_name,
                "role": emp.designation,
                "designation": emp.designation,
                "reporting_manager": emp.reporting_manager,
                "profile_image": get_profile_image_url(emp),
                "status": status,
                "check_in": attendance.check_in.strftime("%I:%M %p") if attendance and attendance.check_in else "-",
                "check_out": attendance.check_out.strftime("%I:%M %p") if attendance and attendance.check_out else "-",
                "check_in_ip": attendance.check_in_ip if attendance else None,
                "check_out_ip": attendance.check_out_ip if attendance else None,
                "lunch_break": attendance.lunch_break if attendance else False,
                "tea_break": attendance.tea_break if attendance else False,
                "is_paused": attendance.is_paused if attendance else False,
                "is_shift_changed": is_shift_changed,
                "approved_shift": approved_shift,
                "is_wfh": is_wfh,
                "is_permanent_wfh": is_permanent_wfh,
                "is_permission": is_permission_active,
                "permission_from": permission_from,
                "permission_to": permission_to,
                "permission_hours": permission_hours,
                "working_hours": working_hours,
                "total_hours": total_hours,
                "leave_type": leave.leave_type if leave else None,
                "total_days": float(leave.total_days) if leave and leave.total_days is not None else None,
                "leave_duration": leave_duration,
            })

        # Store in Redis for next 30 seconds
        if r:
            try:
                r.setex(cache_key, CACHE_TTL, json.dumps(result))
            except Exception:
                pass

        return jsonify(result)
    except Exception as e:
        print("TEAM ATTENDANCE BY ID ERROR:", str(e))
        return jsonify({"error": str(e)}), 500

@employees_bp.route(

    "/roles/<int:team_id>",
    methods=["GET"]
)
def get_roles_by_team(team_id):

    roles = Role.query.filter_by(
        team_id=team_id
    ).all()

    return jsonify([
        {
            "id": role.id,
            "name": role.name
        }
        for role in roles
    ])

@employees_bp.route(
    "/profile/<int:user_id>",
    methods=["GET"]
)
def get_employee_profile(user_id):

    employee = Employee.query.filter_by(
        user_id=user_id
    ).first()

    if not employee:
        return jsonify({
            "success": False,
            "message": "Employee not found"
        }), 404

    return jsonify({
        "success": True,
        "data": {
            "id": employee.id,
            "employee_id": employee.employee_id,
            "first_name": employee.first_name,
            "last_name": employee.last_name,
            "email": employee.email,
            "phone": employee.phone,
            "department": employee.department,
            "designation": employee.designation,
            "joining_date": str(employee.joining_date) if employee.joining_date else None,
            "reporting_manager": employee.reporting_manager
        }
    })

@employees_bp.route(
    "/employee-details/<int:employee_id>",
    methods=["GET"]
)
def get_employee_details(employee_id):

    try:

        employee = Employee.query.get(employee_id)

        if not employee:
            return jsonify({
                "success": False,
                "message": "Employee not found"
            }), 404

        # Payroll Cycle
        today = date.today()

        if today.day >= 25:

            start_date = date(
                today.year,
                today.month,
                25
            )

            if today.month == 12:

                end_date = date(
                    today.year + 1,
                    1,
                    24
                )

            else:

                end_date = date(
                    today.year,
                    today.month + 1,
                    24
                )

        else:

            if today.month == 1:

                start_date = date(
                    today.year - 1,
                    12,
                    25
                )

            else:

                start_date = date(
                    today.year,
                    today.month - 1,
                    25
                )

            end_date = date(
                today.year,
                today.month,
                24
            )

        attendance_records = Attendance.query.filter(
            Attendance.user_id == employee.user_id,
            Attendance.attendance_date >= start_date,
            Attendance.attendance_date <= end_date
        ).all()

        present_days = len([
            a for a in attendance_records
            if a.status == "Present"
        ])

        absent_days = len([
            a for a in attendance_records
            if a.status == "Absent"
        ])

        absent_dates = [
            str(a.attendance_date)
            for a in attendance_records
            if a.status == "Absent"
        ]

        leave_requests = LeaveRequest.query.filter(
            LeaveRequest.employee_id == employee.employee_id,
            LeaveRequest.status == "Approved",
            LeaveRequest.from_date >= start_date,
            LeaveRequest.to_date <= end_date
        ).all()

        total_leave_days = sum(
            leave.total_days or 0
            for leave in leave_requests
        )

        leave_history = []

        for leave in leave_requests:

            leave_history.append({
                "leave_type": leave.leave_type,
                "from_date": str(leave.from_date),
                "to_date": str(leave.to_date),
                "total_days": leave.total_days,
                "status": leave.status,
                "reason": leave.reason
            })

        return jsonify({
            "success": True,
            "employee": {

                "id": employee.id,

                "employee_id":
                    employee.employee_id,

                "name":
                    f"{employee.first_name} {employee.last_name}",

                "email":
                    employee.email,

                "phone":
                    employee.phone,

                "department":
                    employee.department,

                "designation":
                    employee.designation,

                "reporting_manager":
                    employee.reporting_manager,

                "salary":
                    employee.salary,

                "shift_timing":
                    employee.shift_timing,

                "work_mode":
                    employee.work_mode,

                "joining_date":
                    str(employee.joining_date),

                "present_days":
                    present_days,

                "leave_days":
                    total_leave_days,

                "absent_days":
                    absent_days,

                "absent_dates":
                    absent_dates,

                "sick_leave":
                    employee.sick_leave,

                "casual_leave":
                    employee.casual_leave,

                "privilege_leave":
                    employee.privilege_leave,
                "earned_leave":
                    employee.privilege_leave,

                "attendance_history": [
                    {
                        "date":
                            str(att.attendance_date),

                        "status":
                            att.status,

                        "check_in":
                            att.check_in.strftime(
                                "%I:%M %p"
                            )
                            if att.check_in
                            else None,

                        "check_out":
                            att.check_out.strftime(
                                "%I:%M %p"
                            )
                            if att.check_out
                            else None,

                        "working_hours":
                            att.total_hours
                    }
                    for att in attendance_records
                ],

                "leave_history":
                    leave_history
            }
        })

    except Exception as e:

        return jsonify({
            "success": False,
            "message": str(e)
        }), 500

@employees_bp.route("/<int:employee_id>/status", methods=["POST"])
def update_employee_status(employee_id):
    try:
        employee = Employee.query.filter_by(employee_id=str(employee_id)).first()
        if not employee:
            return jsonify({
                "success": False,
                "message": "Employee not found"
            }), 404

        data = request.get_json() or {}
        is_active = data.get("is_active", True)

        employee.is_active = is_active
        employee.status = "Active" if is_active else "Inactive"
        if not is_active:
            employee.deactivation_reason = data.get("deactivation_reason")
            lwd_str = data.get("last_working_date")
            if lwd_str:
                employee.last_working_date = datetime.strptime(lwd_str, "%Y-%m-%d").date()
        else:
            employee.deactivation_reason = None
            employee.last_working_date = None

        # Disable/enable linked User portal access
        user = User.query.get(employee.user_id)
        if user:
            user.is_active = is_active
            user.status = "active" if is_active else "inactive"

        db.session.commit()
        invalidate_employee_cache()
        return jsonify({
            "success": True,
            "message": "Employee status updated successfully"
        })
    except Exception as err:
        db.session.rollback()
        return jsonify({
            "success": False,
            "error": str(err)
        }), 500

@employees_bp.route("/departments", methods=["GET"])
@auth_required
def get_unique_departments():
    try:
        # Fetch unique departments from Employee table where department is not null or empty
        records = db.session.query(Employee.department).distinct().all()
        departments = sorted(list(set(
            [r[0].strip() for r in records if r[0] and r[0].strip() and r[0].strip() != "-"]
        )))
        return jsonify({
            "success": True,
            "departments": departments
        })
    except Exception as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500