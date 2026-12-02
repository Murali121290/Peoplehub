"""034_add_reporting_manager_id_to_employees

Adds reporting_manager_id column to employees table and backfills unique manager matches.
"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.engine.reflection import Inspector

revision = "034"
down_revision = "033"
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    inspector = Inspector.from_engine(conn)
    tables = inspector.get_table_names()

    if "employees" not in tables:
        return

    columns = [c["name"] for c in inspector.get_columns("employees")]
    if "reporting_manager_id" not in columns:
        op.add_column(
            "employees",
            sa.Column("reporting_manager_id", sa.String(50), nullable=True),
        )
        print("[034] Added column 'reporting_manager_id' to 'employees'.")
    else:
        print("[034] Column 'reporting_manager_id' already exists in 'employees'.")

    # Backfill reporting_manager_id only when the manager's full name is unique
    rows = conn.execute(
        sa.text(
            "SELECT id, employee_id, first_name, last_name, is_active FROM employees"
        )
    ).fetchall()

    name_to_ids = {}
    for row in rows:
        emp_id = (row.employee_id or "").strip()
        if not emp_id:
            continue
        if row.is_active is False:
            continue
        full_name = f"{row.first_name or ''} {row.last_name or ''}".strip().lower()
        full_name = " ".join(full_name.split())
        if full_name:
            name_to_ids.setdefault(full_name, []).append(emp_id)

    emp_rows = conn.execute(
        sa.text(
            "SELECT id, reporting_manager, reporting_manager_id FROM employees"
        )
    ).fetchall()

    updated = 0
    for row in emp_rows:
        if (row.reporting_manager_id or "").strip():
            continue
        mgr_name = " ".join((row.reporting_manager or "").strip().lower().split())
        if not mgr_name:
            continue
        matched_ids = name_to_ids.get(mgr_name, [])
        if len(matched_ids) == 1:
            conn.execute(
                sa.text(
                    "UPDATE employees SET reporting_manager_id = :mgr_id WHERE id = :id"
                ),
                {"mgr_id": matched_ids[0], "id": row.id},
            )
            updated += 1

    print(f"[034] Backfilled reporting_manager_id for {updated} employees with unique manager names.")


def downgrade():
    conn = op.get_bind()
    inspector = Inspector.from_engine(conn)
    tables = inspector.get_table_names()

    if "employees" in tables:
        columns = [c["name"] for c in inspector.get_columns("employees")]
        if "reporting_manager_id" in columns:
            op.drop_column("employees", "reporting_manager_id")
            print("[034] Dropped column 'reporting_manager_id' from 'employees'.")
