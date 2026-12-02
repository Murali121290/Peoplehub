import { API_URL } from "../../config/api";
import React, { useState, useEffect, useMemo, Suspense, lazy } from "react";
import { formatDateStr } from "../../utils/date";
import { debounce } from "../../utils/debounce";
import { apiService } from "../../services/api";
import { getEmployees, getCachedEmployeesSync } from "../../services/employeesCache";
import {
  HomeIcon,
  UserGroupIcon,
  ClockIcon,
  BuildingOfficeIcon,
  CalendarDaysIcon,
  ChartBarIcon,
  DocumentTextIcon,
  Cog6ToothIcon,
  PlusIcon,
  CurrencyDollarIcon,
  ArrowPathIcon,
  ClipboardDocumentListIcon,
} from "@heroicons/react/24/outline";
import { toast } from "react-hot-toast";
import { socket } from "../../services/socket";

import DashboardTab from "./tabs/DashboardTab";
const DirectoryTab = lazy(() => import("./tabs/DirectoryTab"));
const AttendanceTab = lazy(() => import("./tabs/AttendanceTab"));
const LeaveTab = lazy(() => import("./tabs/LeaveTab"));
const ShiftTab = lazy(() => import("./tabs/ShiftTab"));
const HolidayTab = lazy(() => import("./tabs/HolidayTab"));
const PayrollPage = lazy(() => import("./tabs/PayrollPage"));
const PerformanceTab = lazy(() => import("./tabs/PerformanceTab"));
const DocumentsTab = lazy(() => import("./tabs/DocumentsTab"));
const SettingsTab = lazy(() => import("./tabs/SettingsTab"));
const ProfileTab = lazy(() =>
  import("../employee/tabs/ProfileTab").then((m) => ({ default: m.ProfileTab }))
);
import AddEmployeeModal from "./modals/AddEmployeeModal";
import ProfileCompleteModal from "./modals/ProfileCompleteModal";
import AddTeamModal from "./modals/AddTeamModal";
import { Tabs } from "../../components/ui/Tabs";
import ConfirmDialog from "../../components/ui/Modal/ConfirmDialog";
import { Modal } from "../../components/ui/Modal";
import { BookLoader } from "../../components/ui/Spinner";
const NAV = [
  { id: "dashboard", label: "Dashboard" },
  { id: "directory", label: "Employee Directory" },
  { id: "attendance", label: "Attendance" },
  { id: "leave", label: "Leave Requests" },
  { id: "shift", label: "Shift Requests" },
  { id: "holiday", label: "Holiday Calendar" },
  { id: "payroll", label: "Payroll" },
  { id: "performance", label: "Performance" },
  { id: "documents", label: "Documents" },
  { id: "settings", label: "Settings" },
];

const DEFAULT_NEW_EMP = {
  id: "",
  user_id: "",
  employee_id: "",
  first_name: "",
  last_name: "",
  email: "",
  phone: "",
  role_id: "",
  access_level: "",
  company_email: "",
  password: "Welcome_PeopleHub",
  team_id: "",
  department: "",
  designation: "",
  role: "",
  reporting_manager: "",
  reporting_manager_id: "",
  joining_date: "",
  salary: "",
  shift_timing: "",
  work_mode: "Office",
  status: "Active",
};

const DEFAULT_PROFILE_DATA = {
  dob: "",
  gender: "",
  marital_status: "",
  blood_group: "",
  address: "",
  city: "",
  state: "",
  country: "",
  pincode: "",
  pan_number: "",
  aadhaar_number: "",
  bank_name: "",
  account_number: "",
  ifsc_code: "",
  qualification: "",
  college: "",
  passing_year: "",
  skills: "",
  emergency_contact_name: "",
  emergency_contact_number: "",
};

const NAV_ICONS: Record<string, React.ElementType> = {
  dashboard: HomeIcon,
  directory: UserGroupIcon,
  attendance: ClockIcon,
  leave: ClipboardDocumentListIcon,
  shift: ArrowPathIcon,
  holiday: CalendarDaysIcon,
  payroll: CurrencyDollarIcon,
  performance: ChartBarIcon,
  documents: DocumentTextIcon,
  settings: Cog6ToothIcon,
};

const BASE_URL = `${API_URL}/api`;

const getHrSnapshotKey = () =>
  `peoplehub_hr_swr_${localStorage.getItem("user_id") || "anon"}`;

const readHrSnapshot = () => {
  try {
    const raw = sessionStorage.getItem(getHrSnapshotKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
};

export default function HRAdminDashboard() {
  const initialHrSnapshot = useMemo(() => readHrSnapshot(), []);
  const initialCachedEmps = useMemo(() => {
    const list = initialHrSnapshot?.employees || getCachedEmployeesSync();
    return Array.isArray(list)
      ? list.filter((emp: any) => emp.access_level?.toLowerCase() !== "admin")
      : [];
  }, [initialHrSnapshot]);
  const hasInitialHrCache =
    initialCachedEmps.length > 0 ||
    (initialHrSnapshot?.teams?.length || 0) > 0 ||
    (initialHrSnapshot?.teamOverview?.length || 0) > 0;

  const [isPageLoading, setIsPageLoading] = useState(() => !hasInitialHrCache);
  const [isRefreshing, setIsRefreshing] = useState(hasInitialHrCache);
  const [nav, setNav] = useState("dashboard");
  const [search, setSearch] = useState("");
  const [leaves, setLeaves] = useState<any[]>(initialHrSnapshot?.leaves || []);
  const [shifts, setShifts] = useState<any[]>(initialHrSnapshot?.shifts || []);
  const [employees, setEmployees] = useState<any[]>(initialCachedEmps);
  const [attendance, setAttendance] = useState<any[]>(initialHrSnapshot?.attendance || []);
  const [teams, setTeams] = useState<any[]>(initialHrSnapshot?.teams || []);
  const [teamOverview, setTeamOverview] = useState<any[]>(initialHrSnapshot?.teamOverview || []);
  const [roles, setRoles] = useState<any[]>(initialHrSnapshot?.roles || []);
  const [addEmpOpen, setAddEmpOpen] = useState(false);
  const [addTeamOpen, setAddTeamOpen] = useState(false);
  const [editingTeam, setEditingTeam] = useState<any>(null);
  const [profileCompleteOpen, setProfileCompleteOpen] = useState(false);
  const [currentEmployee, setCurrentEmployee] = useState<any>(null);
  const [profileImage, setProfileImage] = useState<any>(null);
  const [newEmp, setNewEmp] = useState(DEFAULT_NEW_EMP);
  const [profileData, setProfileData] = useState(DEFAULT_PROFILE_DATA);
  const [isEditMode, setIsEditMode] = useState(false);
  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [resetAllOpen, setResetAllOpen] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [isActionLoading, setIsActionLoading] = useState(false);
  const [detailedEditOpen, setDetailedEditOpen] = useState(false);
  const [detailedEditEmployeeId, setDetailedEditEmployeeId] = useState<string | number | null>(null);
  const [isEmployeesLoading, setIsEmployeesLoading] = useState(false);

  // --- API Calls ---
  const fetchEmployees = async (force = true) => {
    setIsEmployeesLoading(true);
    try {
      const dataList = await getEmployees(force);
      const nonAdmins = dataList.filter((emp: any) => {
        return emp.access_level?.toLowerCase() !== 'admin';
      });
      setEmployees(nonAdmins);
    } catch (error) {
      console.error(error);
      setEmployees([]);
    } finally {
      setIsEmployeesLoading(false);
    }
  };

  const fetchAttendance = async () => {
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${BASE_URL}/attendance/`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const data = await response.json();
      setAttendance(Array.isArray(data) ? data : []);
    } catch (error) {
      console.error("Attendance Error:", error);
      setAttendance([]);
    }
  };

  const fetchLeaveRequests = async () => {
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${BASE_URL}/leaves/`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const data = await response.json();
      const dataList = Array.isArray(data) ? data : [];
      const formatted = dataList.map((leave: any) => {
        const isPermission = leave.request_type === "Permission";

        const formatTime = (timeStr: string) => {
          if (!timeStr) return "";
          const parts = timeStr.split(":");
          if (parts.length >= 2) {
            return `${parts[0]}:${parts[1]}`;
          }
          return timeStr;
        };

        const timeRange = (leave.from_time && leave.to_time)
          ? `${formatTime(leave.from_time)} - ${formatTime(leave.to_time)}`
          : "";

        return {
          id: leave.id,
          empId: leave.employee_id,
          empName: leave.employee_name,
          av: leave.employee_name
            ?.split(" ")
            ?.map((n: string) => n[0])
            ?.join("")
            ?.toUpperCase(),
          type: isPermission ? "Permission" : leave.leave_type,
          from: isPermission ? formatDateStr(leave.permission_date) : formatDateStr(leave.from_date),
          to: isPermission ? timeRange : formatDateStr(leave.to_date),
          days: leave.total_days,
          reason: leave.reason,
          status: leave.status?.toLowerCase(),
          reporting_manager: leave.reporting_manager,
          // Keep raw fields for calculations like counts
          employee_id: leave.employee_id,
          from_date: leave.from_date,
          to_date: leave.to_date,
        };
      });
      setLeaves(formatted);
    } catch (error) {
      console.error("Leave Fetch Error:", error);
      setLeaves([]);
    }
  };

  const fetchShiftRequests = async () => {
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${BASE_URL}/shifts/`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const data = await response.json();
      setShifts(Array.isArray(data) ? data : []);
    } catch (error) {
      console.error("Shift Fetch Error:", error);
      setShifts([]);
    }
  };

  const fetchTeams = async () => {
    try {
      const res = await apiService.getTeams();
      const sortedTeams = (res.data.teams || []).sort((a: any, b: any) =>
        (a.name || "").localeCompare(b.name || "")
      );
      setTeams(sortedTeams);
    } catch (err) {
      console.error(err);
    }
  };

  const fetchRoles = async () => {
    try {
      const res = await apiService.getRoles();
      setRoles(res.data.roles || []);
    } catch (err) {
      console.error(err);
    }
  };

  const fetchTeamOverview = async () => {
    try {
      const res = await apiService.getTeamOverview();
      setTeamOverview(res.data || []);
    } catch (err) {
      console.error(err);
    }
  };

  useEffect(() => {
    try {
      sessionStorage.setItem(
        getHrSnapshotKey(),
        JSON.stringify({
          employees,
          attendance,
          leaves,
          shifts,
          teams,
          teamOverview,
          roles,
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [employees, attendance, leaves, shifts, teams, teamOverview, roles]);

  useEffect(() => {
    const init = async () => {
      if (hasInitialHrCache) {
        setIsRefreshing(true);
      } else {
        setIsPageLoading(true);
      }
      try {
        const corePromises = Promise.all([
          fetchEmployees(false),
          fetchTeams(),
          fetchRoles(),
          fetchTeamOverview(),
        ]);
        const backgroundPromises = Promise.all([
          fetchAttendance(),
          fetchLeaveRequests(),
          fetchShiftRequests(),
        ]);
        await corePromises;
        setIsPageLoading(false);
        await backgroundPromises;
      } catch (err) {
        console.error(err);
      } finally {
        setIsPageLoading(false);
        setIsRefreshing(false);
      }
    };
    init();

    const handleLeaveUpdate = debounce(() => fetchLeaveRequests(), 1500);
    const handleShiftUpdate = debounce(() => fetchShiftRequests(), 1500);
    const handleAttendanceUpdate = debounce(() => fetchAttendance(), 1500);

    socket.on("leave_update", handleLeaveUpdate);
    socket.on("shift_update", handleShiftUpdate);
    socket.on("attendance_update", handleAttendanceUpdate);

    return () => {
      handleLeaveUpdate.cancel();
      handleShiftUpdate.cancel();
      handleAttendanceUpdate.cancel();
      socket.off("leave_update", handleLeaveUpdate);
      socket.off("shift_update", handleShiftUpdate);
      socket.off("attendance_update", handleAttendanceUpdate);
    };
  }, []);

  // --- Counts ---
  const counts = useMemo(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    const today = `${year}-${month}-${day}`;

    const presentEmployeeIds = [
      ...new Set(
        attendance
          .filter((att) => {
            const status = (att.status || "").toLowerCase();
            return att.attendance_date === today && (status === "present" || status === "late");
          })
          .map((att) => att.user_id),
      ),
    ];
    const activeEmployees = employees.filter((emp) =>
      presentEmployeeIds.includes(emp.user_id),
    ).length;

    const onLeaveEmployees = employees.filter((emp) => {
      return leaves.some((leave) => {
        const isUserMatch = String(leave.employee_id) === String(emp.employee_id);
        if (!isUserMatch) return false;

        const isApproved = (leave.status || "").toLowerCase() === "approved";
        if (!isApproved) return false;

        try {
          const fromDate = new Date(leave.from_date).toISOString().split("T")[0];
          const toDate = new Date(leave.to_date).toISOString().split("T")[0];
          return fromDate <= today && today <= toDate;
        } catch (e) {
          return false;
        }
      });
    }).length;

    return {
      total: employees.length,
      active: activeEmployees,
      onLeave: onLeaveEmployees,
      pendingLeaves: leaves.filter((leave) => leave.status?.toLowerCase() === "pending")
        .length,
    };
  }, [employees, attendance, leaves]);

  const filteredEmps = employees.filter(
    (e) =>
      `${e.first_name || ""} ${e.last_name || ""}`
        .toLowerCase()
        .includes(search.toLowerCase()) ||
      String(e.employee_id || "")
        .toLowerCase()
        .includes(search.toLowerCase()) ||
      (e.department || "").toLowerCase().includes(search.toLowerCase()) ||
      (e.designation || "").toLowerCase().includes(search.toLowerCase()) ||
      (e.reporting_manager || "")
        .toLowerCase()
        .includes(search.toLowerCase()),
  ).map((emp) => {
    // ── Today's date string (YYYY-MM-DD) ──────────────────────────────────
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    // ── Today's attendance ────────────────────────────────────────────────
    const todayAtt = attendance.find(
      (a: any) => a.user_id === emp.user_id && a.attendance_date === todayStr
    );

    // ── Today's approved leave ─────────────────────────────────────────────
    const onLeaveToday = leaves.some((l: any) => {
      const empMatch = String(l.employee_id) === String(emp.employee_id);
      if (!empMatch) return false;
      if ((l.status || "").toLowerCase() !== "approved") return false;
      try {
        const from = new Date(l.from_date).toISOString().split("T")[0];
        const to = new Date(l.to_date).toISOString().split("T")[0];
        return from <= todayStr && todayStr <= to;
      } catch { return false; }
    });

    // ── Today's attendance status ──────────────────────────────────────────
    let today_status = "Absent";
    if (todayAtt) {
      const attStatus = (todayAtt.status || "").toLowerCase();
      if (attStatus === "present" || attStatus === "late" || todayAtt.check_in) {
        today_status = todayAtt.check_out ? "Checked Out" : "Present";
      }
    } else if (onLeaveToday) {
      today_status = "On Leave";
    }

    // ── Today's effective shift ────────────────────────────────────────────
    const approvedShiftReq = shifts.find((s: any) => {
      const empMatch = String(s.employee_id) === String(emp.employee_id);
      if (!empMatch) return false;
      if ((s.status || "").toLowerCase() !== "approved") return false;
      try {
        const from = new Date(s.from_date).toISOString().split("T")[0];
        const to = new Date(s.to_date).toISOString().split("T")[0];
        return from <= todayStr && todayStr <= to;
      } catch { return false; }
    });

    let today_shift = emp.shift_timing || "General Shift";
    let today_shift_type: "permanent" | "wfh" | "changed" = "permanent";

    if (approvedShiftReq) {
      if (approvedShiftReq.requested_shift && approvedShiftReq.requested_shift !== "WFH") {
        today_shift = approvedShiftReq.requested_shift;
        today_shift_type = "changed";
      }
    }

    const isWfhToday = approvedShiftReq
      ? (approvedShiftReq.requested_work_mode === "WFH" || approvedShiftReq.request_type === "WFH" || approvedShiftReq.requested_shift === "WFH")
      : (emp.work_mode === "WFH" || (emp.shift_timing || "").toUpperCase() === "WFH");

    if (isWfhToday) {
      today_shift_type = "wfh";
      if (today_shift === "WFH") {
        today_shift = "General Shift";
      }
    }

    return { ...emp, today_status, today_shift, today_shift_type };
  }).sort((a, b) => {
    const idA = String(a.employee_id || "");
    const idB = String(b.employee_id || "");
    return idA.localeCompare(idB, undefined, { numeric: true });
  });

  // --- Handlers ---
  const handleApproveLeave = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/leaves/approve/${id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${localStorage.getItem("token")}`
        }
      });
      const data = await response.json();
      if (data.success) fetchLeaveRequests();
    } catch (error) {
      console.error(error);
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleRejectLeave = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/leaves/reject/${id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${localStorage.getItem("token")}`
        }
      });
      const data = await response.json();
      if (data.success) fetchLeaveRequests();
    } catch (error) {
      console.error(error);
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleApproveShift = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/shifts/approve/${id}`, {
        method: "PUT",
      });
      const data = await response.json();
      if (data.success) {
        toast.success("Shift request approved successfully");
        fetchShiftRequests();
        fetchAttendance();
      } else {
        toast.error(data.message || "Failed to approve shift request");
      }
    } catch (error) {
      console.error(error);
      toast.error("Error approving shift request");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleRejectShift = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/shifts/reject/${id}`, {
        method: "PUT",
      });
      const data = await response.json();
      if (data.success) {
        toast.success("Shift request rejected successfully");
        fetchShiftRequests();
      } else {
        toast.error(data.message || "Failed to reject shift request");
      }
    } catch (error) {
      console.error(error);
      toast.error("Error rejecting shift request");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleAddEmployee = async (e: any) => {
    e.preventDefault();
    setIsActionLoading(true);
    try {

      const formData = new FormData();


      formData.append("employee_id", newEmp.employee_id);
      formData.append("first_name", newEmp.first_name);
      formData.append("last_name", newEmp.last_name);
      formData.append("email", newEmp.email);
      formData.append("phone", newEmp.phone);
      formData.append("joining_date", newEmp.joining_date);
      formData.append("salary", newEmp.salary);

      formData.append("team_id", newEmp.team_id);
      formData.append("department", newEmp.department || "");
      formData.append("designation", newEmp.designation || "");

      formData.append("role_id", String(newEmp.role_id || ""));

      formData.append("reporting_manager", newEmp.reporting_manager);
      formData.append("reporting_manager_id", newEmp.reporting_manager_id || "");

      formData.append("company_email", newEmp.company_email);
      formData.append("password", newEmp.password);
      formData.append("access_level", newEmp.access_level);

      formData.append("status", newEmp.status);
      formData.append(
        "shift_timing",
        newEmp.shift_timing || ""
      );
      formData.append(
        "work_mode",
        newEmp.work_mode || "Office"
      );

      if (profileImage) {
        formData.append("profile_image", profileImage);
      }

      // Determine method and URL based on edit mode
      const method = isEditMode ? "PATCH" : "POST";
      const url = isEditMode
        ? `${BASE_URL}/employees/${newEmp.employee_id}`
        : `${BASE_URL}/employees/`;

      const token = localStorage.getItem("token");
      const response = await fetch(url, {
        method,
        body: formData,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });


      const text = await response.text();

      let data: any = {};
      try {
        data = JSON.parse(text);
      } catch (e) {
      }


      if (!response.ok) {
        throw new Error(data.message || "Failed to save employee");
      }

      toast.success(isEditMode ? "Employee Updated Successfully" : "Employee Added Successfully");

      await fetchEmployees(true);
      await fetchTeams();
      await fetchTeamOverview();

      setAddEmpOpen(false);

      setNewEmp(DEFAULT_NEW_EMP);

      setIsEditMode(false);
    } catch (error: any) {
      console.error(error);

      toast.error(error.message || "Error saving employee");
    } finally {
      setIsActionLoading(false);
    }
  };
  const handleEditEmployee = async (employee: any) => {
    setIsActionLoading(true);
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(`${BASE_URL}/employees/${employee.employee_id}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const fullEmployee = await response.json();

      const storedManager = (fullEmployee.reporting_manager ?? "").trim();
      const resolvedManager = (() => {
        if (!storedManager) return "";
        const exact = employees.find(
          (e) => `${e.first_name} ${e.last_name}`.trim() === storedManager
        );
        if (exact) return `${exact.first_name} ${exact.last_name}`.trim();
        const partial = employees.find((e) =>
          `${e.first_name} ${e.last_name}`
            .trim()
            .toLowerCase()
            .startsWith(storedManager.toLowerCase())
        );
        if (partial) return `${partial.first_name} ${partial.last_name}`.trim();
        return storedManager;
      })();

      setNewEmp({
        ...DEFAULT_NEW_EMP,
        id: fullEmployee.id ?? employee.id,
        user_id: fullEmployee.user_id ?? "",
        employee_id: fullEmployee.employee_id ?? "",
        first_name: fullEmployee.first_name ?? "",
        last_name: fullEmployee.last_name ?? "",
        email: fullEmployee.email ?? "",
        company_email: fullEmployee.company_email ?? fullEmployee.email ?? "",
        phone: fullEmployee.phone ?? "",
        joining_date: fullEmployee.joining_date
          ? fullEmployee.joining_date.substring(0, 10)
          : "",
        salary: fullEmployee.salary ?? "",
        team_id: fullEmployee.team_id ?? "",
        department: fullEmployee.department ?? "",
        designation: fullEmployee.designation ?? "",
        role: fullEmployee.designation ?? "",
        role_id: fullEmployee.role_id ?? "",
        reporting_manager: resolvedManager,
        reporting_manager_id: fullEmployee.reporting_manager_id ?? "",
        access_level: fullEmployee.access_level ?? "",
        shift_timing: (fullEmployee.shift_timing ?? "").toUpperCase() === "WFH" ? "General Shift" : (fullEmployee.shift_timing ?? ""),
        work_mode: (fullEmployee.shift_timing ?? "").toUpperCase() === "WFH" ? "WFH" : (fullEmployee.work_mode ?? "Office"),
        status: fullEmployee.status ?? "active",
        password: "",
      });

      setProfileImage(null);
      setIsEditMode(true);
      setAddEmpOpen(true);
    } catch (error) {
      console.error("Failed to fetch employee details for edit:", error);
      toast.error("Could not load employee details. Please try again.");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleEditDetailedProfile = (employee: any) => {
    if (employee && employee.employee_id) {
      setDetailedEditEmployeeId(employee.employee_id);
      setDetailedEditOpen(true);
    }
  };

  const handleProfileComplete = async () => {
    if (!currentEmployee) return;
    setIsActionLoading(true);
    try {
      const token = localStorage.getItem("token");
      const response = await fetch(
        `${BASE_URL}/employees/${currentEmployee.employee_id}`,
        {
          method: "PATCH",
          headers: { 
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify(profileData),
        },
      );
      const data = await response.json();
      toast.success(data.message || "Profile Completed Successfully");
      setProfileCompleteOpen(false);
      setProfileData(DEFAULT_PROFILE_DATA);
    } catch (error) {
      console.error(error);
      toast.error("Error completing profile");
    } finally {
      setIsActionLoading(false);
    }
  };

  const navTabs = NAV.map((item) => ({
    id: item.id,
    label: item.label,
    icon: NAV_ICONS[item.id],
  }));

  if (isPageLoading) {
    return <BookLoader />;
  }

  return (
    <div className="min-h-screen bg-neutral-50 font-sans">
      {isActionLoading && <BookLoader />}

      {/* Header */}
      <header className="sticky top-0 z-40 bg-white border-b border-neutral-200">
        <div className="flex items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-[10px] bg-primary-500 flex items-center justify-center">
              <BuildingOfficeIcon className="w-[22px] h-[22px] text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <div className="text-base font-extrabold text-neutral-800">
                  HR Admin Dashboard
                </div>
                {isRefreshing && (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-primary-50 text-primary-700 border border-primary-200/80">
                    <span className="w-1.5 h-1.5 rounded-full bg-primary-500 animate-ping" />
                    Syncing latest...
                  </span>
                )}
              </div>
              <div className="text-xs text-neutral-400 mt-0.5">
                {navTabs.find((n) => n.id === nav)?.label}
              </div>
            </div>
          </div>
        </div>

        {/* Navigation — Employee Dashboard style */}
        <nav className="bg-white border-t border-neutral-100">
          <div className="px-4">
            <div className="flex space-x-1 overflow-x-auto py-2">
              {navTabs.map((item) => {
                const Icon = item.icon;
                const isActive = nav === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setNav(item.id)}
                    className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all whitespace-nowrap ${
                      isActive
                        ? "bg-primary-50 text-primary-700 border-b-2 border-primary-600"
                        : "text-neutral-600 hover:bg-neutral-50 hover:text-neutral-800"
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </nav>
      </header>

      {/* Main Content */}
      <main className="p-6">
        <Suspense fallback={<BookLoader />}>
          {nav === "dashboard" && (
            <DashboardTab
              counts={counts}
              teamOverview={teamOverview}
              teams={teams}
              onEditTeam={(team) => {
                setEditingTeam(team);
                setAddTeamOpen(true);
              }}
              onCreateTeam={() => {
                setEditingTeam(null);
                setAddTeamOpen(true);
              }}
            />
          )}
          {nav === "directory" && (
            <DirectoryTab
              filteredEmps={filteredEmps}
              search={search}
              onSearchChange={setSearch}
              onAddEmployee={() => {
                setIsEditMode(false);
                setNewEmp(DEFAULT_NEW_EMP);
                setProfileImage(null);
                setAddEmpOpen(true);
              }}
              onEditEmployee={handleEditEmployee}
              onEditDetailedProfile={handleEditDetailedProfile}
              onResetPassword={async (userId) => {
                if (!userId) {
                  toast.error("User ID not found for this employee");
                  return;
                }
                setResetUserId(userId);
              }}
              onResetAllPasswords={async () => {
                setResetAllOpen(true);
              }}
              BASE_URL={BASE_URL}
              onStatusChange={() => fetchEmployees(true)}
              isLoading={isEmployeesLoading}
            />
          )}
          {nav === "attendance" && (
            <AttendanceTab attendance={attendance} BASE_URL={BASE_URL} />
          )}
          {nav === "leave" && (
            <LeaveTab
              leaves={leaves}
              onApprove={handleApproveLeave}
              onReject={handleRejectLeave}
            />
          )}
          {nav === "shift" && (
            <ShiftTab
              shifts={shifts}
              onApprove={handleApproveShift}
              onReject={handleRejectShift}
            />
          )}
          {nav === "holiday" && <HolidayTab />}
          {nav === "payroll" && <PayrollPage />}
          {nav === "performance" && <PerformanceTab />}
          {nav === "documents" && <DocumentsTab />}
          {nav === "settings" && <SettingsTab employees={employees} />}
        </Suspense>
      </main>

      {/* Modals */}
      {addEmpOpen && (
        <AddEmployeeModal
          newEmp={newEmp}
          setNewEmp={setNewEmp}
          employees={employees}
          teams={teams}
          roles={roles}
          isEdit={isEditMode}
          profileImage={profileImage}
          setProfileImage={setProfileImage}
          onSubmit={handleAddEmployee}
          onClose={() => setAddEmpOpen(false)}
        />
      )}
      {profileCompleteOpen && currentEmployee && (
        <ProfileCompleteModal
          currentEmployee={currentEmployee}
          profileData={profileData}
          setProfileData={setProfileData}
          onSubmit={handleProfileComplete}
          onClose={() => setProfileCompleteOpen(false)}
        />
      )}
      {addTeamOpen && (
        <AddTeamModal
          isOpen={addTeamOpen}
          onClose={() => {
            setAddTeamOpen(false);
            setEditingTeam(null);
          }}
          onSuccess={() => {
            fetchTeams();
            fetchTeamOverview();
            fetchRoles();
          }}
          isEdit={!!editingTeam}
          teamData={editingTeam}
        />
      )}
      {detailedEditOpen && detailedEditEmployeeId && (
        <Modal
          isOpen={detailedEditOpen}
          onClose={() => {
            setDetailedEditOpen(false);
            setDetailedEditEmployeeId(null);
            fetchEmployees(true);
          }}
          size="full"
          title="Edit Employee Profile"
        >
          <div className="p-1 max-w-[1400px] mx-auto">
            <Suspense fallback={<BookLoader />}>
              <ProfileTab employeeId={detailedEditEmployeeId} initialEditing={true} />
            </Suspense>
          </div>
        </Modal>
      )}
      <ConfirmDialog
        isOpen={!!resetUserId}
        title="Reset Password"
        message="Are you sure you want to reset this user's password to 'Welcome_PeopleHub'?"
        variant="warning"
        confirmLabel="Reset"
        onConfirm={async () => {
          if (!resetUserId) return;
          setIsResetting(true);
          try {
            const res = await fetch(`${BASE_URL}/users/${resetUserId}/reset-password`, {
              method: "POST",
              headers: { "Authorization": `Bearer ${localStorage.getItem("token")}` }
            });
            const data = await res.json();
            if (res.ok) {
              toast.success("Password reset successfully");
            } else {
              toast.error(data.error || "Failed to reset password");
            }
          } catch (e) {
            toast.error("An error occurred");
          } finally {
            setIsResetting(false);
            setResetUserId(null);
          }
        }}
        onCancel={() => setResetUserId(null)}
        loading={isResetting}
      />
      <ConfirmDialog
        isOpen={resetAllOpen}
        title="Reset All Passwords"
        message="WARNING: Are you sure you want to reset ALL users' passwords to 'Welcome_PeopleHub'?"
        description="This action cannot be undone and will affect all administrators and employees."
        variant="danger"
        confirmLabel="Reset All"
        onConfirm={async () => {
          setIsResetting(true);
          try {
            const res = await fetch(`${BASE_URL}/users/reset-all-passwords`, {
              method: "POST",
              headers: { "Authorization": `Bearer ${localStorage.getItem("token")}` }
            });
            const data = await res.json();
            if (res.ok) {
              toast.success(data.message || "All passwords reset successfully");
            } else {
              toast.error(data.error || "Failed to reset passwords");
            }
          } catch (e) {
            toast.error("An error occurred");
          } finally {
            setIsResetting(false);
            setResetAllOpen(false);
          }
        }}
        onCancel={() => setResetAllOpen(false)}
        loading={isResetting}
      />
    </div>
  );
}
