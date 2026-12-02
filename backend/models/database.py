import os
import urllib.parse
# pyrefly: ignore [missing-import]
from sqlalchemy import create_engine, Column, Integer, String, DateTime, Boolean, Text, ForeignKey, Date, Float, LargeBinary, extract, Time, Numeric, text, JSON, Index
# pyrefly: ignore [missing-import]
from sqlalchemy.ext.declarative import declarative_base
# pyrefly: ignore [missing-import]
from sqlalchemy.orm import sessionmaker, relationship, scoped_session, backref

DATABASE_URL = os.environ.get('DATABASE_URL')
if not DATABASE_URL:
    raise ValueError("DATABASE_URL environment variable is required")

def create_database_if_not_exists(url):
    try:
        parsed = urllib.parse.urlparse(url)
        dbname = parsed.path.lstrip('/')
        if not dbname:
            return
        postgres_url = urllib.parse.urlunparse(parsed._replace(path='/postgres'))
        temp_engine = create_engine(postgres_url, isolation_level="AUTOCOMMIT")
        with temp_engine.connect() as conn:
            exists = conn.execute(text("SELECT 1 FROM pg_database WHERE datname = :dbname"), {"dbname": dbname}).scalar()
            if not exists:
                conn.execute(text(f"CREATE DATABASE {dbname}"))
        temp_engine.dispose()
    except Exception as e:
        print(f"Error checking or creating database: {e}")

create_database_if_not_exists(DATABASE_URL)

# Each uvicorn worker process gets its own pool, so the total connection count
# is workers * (POOL_SIZE + MAX_OVERFLOW). Keep that under Postgres
# max_connections=200 (4 workers * 30 = 120 by default, leaving headroom for
# the scheduler, alembic and admin sessions). The host has only 4 CPUs, so a
# bigger pool would just queue queries inside Postgres instead of in the app.
POOL_SIZE = int(os.environ.get("DB_POOL_SIZE", "20"))
MAX_OVERFLOW = int(os.environ.get("DB_MAX_OVERFLOW", "20"))
POOL_TIMEOUT = int(os.environ.get("DB_POOL_TIMEOUT", "30"))

engine = create_engine(
    DATABASE_URL,
    pool_size=POOL_SIZE,
    max_overflow=MAX_OVERFLOW,
    pool_timeout=POOL_TIMEOUT,
    pool_recycle=300,
    pool_pre_ping=True
)
db_session = scoped_session(sessionmaker(autocommit=False, autoflush=False, expire_on_commit=False, bind=engine))

Base = declarative_base()
Base.query = db_session.query_property()

class DbMock:
    Model = Base
    Column = Column
    Integer = Integer
    String = String
    DateTime = DateTime
    Boolean = Boolean
    Text = Text
    ForeignKey = ForeignKey
    Date = Date
    Float = Float
    LargeBinary = LargeBinary
    relationship = relationship
    backref = backref
    Time = Time
    Numeric = Numeric
    JSON = JSON
    Index = Index
    session = db_session
    extract = extract
    engine = engine

db = DbMock

def init_db(app=None):
    """Initialize database and create tables if they do not exist"""
    try:
        Base.metadata.create_all(bind=engine)
    except Exception as e:
        print(f"Base.metadata.create_all notice: {e}")

    # Ensure status, deactivation_reason and last_working_date columns exist in PostgreSQL
    try:
        with engine.connect() as conn:
            conn.execute(text("ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE"))
            conn.execute(text("ALTER TABLE employees ADD COLUMN IF NOT EXISTS reporting_manager_id VARCHAR(50)"))
            conn.execute(text("ALTER TABLE employees ADD COLUMN IF NOT EXISTS deactivation_reason TEXT"))
            conn.execute(text("ALTER TABLE employees ADD COLUMN IF NOT EXISTS last_working_date DATE"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularization_check_in TIMESTAMP"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularization_check_out TIMESTAMP"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularization_total_hours FLOAT DEFAULT 0.0"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS is_paused BOOLEAN DEFAULT FALSE"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS paused_start TIMESTAMP"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS paused_minutes INTEGER DEFAULT 0"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS added_minutes INTEGER DEFAULT 0"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS remarks TEXT"))
            conn.execute(text("ALTER TABLE attendance ADD COLUMN IF NOT EXISTS used_weekly_grace BOOLEAN DEFAULT FALSE"))
            conn.execute(text("ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS cancelled_dates JSON"))
            conn.execute(text("ALTER TABLE communications ADD COLUMN IF NOT EXISTS poll_data JSON"))
            conn.execute(text("ALTER TABLE communications ADD COLUMN IF NOT EXISTS poll_votes JSON"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS reporting_manager VARCHAR(255)"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS reporting_manager_id VARCHAR(100)"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS service_manager VARCHAR(255)"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS service_manager_id VARCHAR(100)"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS team_id VARCHAR(100)"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS team_name VARCHAR(255)"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS metrics_data JSON"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS employee_overall_score FLOAT DEFAULT 0.0"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS manager_score FLOAT"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS frequency VARCHAR(50) DEFAULT 'quarterly'"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS from_date DATE"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS to_date DATE"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS working_days INTEGER DEFAULT 0"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS leave_days INTEGER DEFAULT 0"))
            conn.execute(text("ALTER TABLE kpi_evaluations ADD COLUMN IF NOT EXISTS holiday_days INTEGER DEFAULT 0"))

            # Ensure manager_kpi_templates table exists
            conn.execute(text("""
                CREATE TABLE IF NOT EXISTS manager_kpi_templates (
                    id SERIAL PRIMARY KEY,
                    manager_id VARCHAR(100) NOT NULL,
                    manager_name VARCHAR(255),
                    template_key VARCHAR(50) NOT NULL DEFAULT 'form_1',
                    template_name VARCHAR(255) NOT NULL DEFAULT 'Form 1',
                    team_id VARCHAR(100),
                    team_name VARCHAR(255),
                    categories JSON,
                    is_default BOOLEAN DEFAULT FALSE,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    CONSTRAINT uq_manager_template UNIQUE (manager_id, template_key)
                )
            """))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_mgr_template_mgr_id ON manager_kpi_templates (manager_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_mgr_template_key ON manager_kpi_templates (template_key)"))
            conn.execute(text("ALTER TABLE manager_kpi_templates ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'draft'"))
            # High-traffic read indexes for attendance, employees, kpi_evaluations, and employee_notifications
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance (attendance_date)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_attendance_user_date ON attendance (user_id, attendance_date)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_employees_employee_id ON employees (employee_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_employees_team_id ON employees (team_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_employees_user_id ON employees (user_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_kpi_eval_archived ON kpi_evaluations (is_archived)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_kpi_eval_emp_id ON kpi_evaluations (employee_id)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_emp_notif_created ON employee_notifications (created_at)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS idx_emp_notif_receiver ON employee_notifications (receiver_name)"))
            conn.commit()
    except Exception as dberr:
        print(f"Error checking/adding employee status columns: {dberr}")

    # Apply Alembic migrations before querying tables, so the schema
    # (e.g. columns added in later migrations) matches the ORM models.
    try:
        from alembic.config import Config as AlembicConfig
        from alembic import command as alembic_command
        alembic_cfg = AlembicConfig("alembic.ini")
        alembic_command.upgrade(alembic_cfg, "head")
        
        # Regularize employee_id in payment_details from internal PK to employee_id code
        try:
            with engine.connect() as conn:
                conn.execute(text("""
                    UPDATE payment_details
                    SET employee_id = e.employee_id
                    FROM employees e
                    WHERE payment_details.employee_id ~ '^[0-9]+$' AND payment_details.employee_id::integer = e.id
                """))
                conn.commit()
        except Exception as data_err:
            print(f"Error regularizing payment_details employee_id: {data_err}")
    except Exception as e:
        print(f"Error running Alembic migrations: {e}")



    # Initialize EmployeeLeaveBalance for all existing employees
    from models.employee import Employee
    from models.leave import LeavePolicy, EmployeeLeaveBalance

    employees = db_session.query(Employee).all()
    policies = db_session.query(LeavePolicy).all()
    existing_balances = {
        (b.employee_id, (b.leave_type or "").strip().lower())
        for b in db_session.query(EmployeeLeaveBalance).all()
    }

    for emp in employees:
        for pol in policies:
            emp_gender = (emp.gender or "").strip().lower()
            pol_gender = (pol.applicable_gender or "All").strip().lower()
            is_applicable = (pol_gender == "all") or (emp_gender == pol_gender)

            pol_lt_normalized = (pol.leave_type or "").strip().lower()
            if is_applicable and (emp.id, pol_lt_normalized) not in existing_balances:
                balance = EmployeeLeaveBalance(
                    employee_id=emp.id,
                    leave_type=pol.leave_type.strip(),
                    available=pol.yearly_limit
                )
                db_session.add(balance)
                existing_balances.add((emp.id, pol_lt_normalized))
    db_session.commit()

    return db
