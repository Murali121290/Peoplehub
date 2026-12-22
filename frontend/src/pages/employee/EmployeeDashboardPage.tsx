import { API_URL, getProfileImageUrl } from "../../config/api";
import React, { useState, useEffect, useMemo, useRef, Suspense, lazy } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "react-hot-toast";
import { getEmployees, getCachedEmployeesSync } from "../../services/employeesCache";
import { fetchWithTimeout } from "../../services/fetchWithTimeout";
import {
  HomeIcon,
  CheckCircleIcon,
  ClockIcon,
  CalendarDaysIcon,
  ChartBarIcon,
  UserCircleIcon,
  SparklesIcon,
  BanknotesIcon,
  BriefcaseIcon,
} from "@heroicons/react/24/outline";
import { motion } from "framer-motion";
import { useAuthStore } from "../../store/authStore";
import { Attendance } from "../../types/employee.types";

import { socket } from "../../services/socket";
import ConfirmModal from "./components/ConfirmModal";
import PopupModal from "./components/PopupModal";
import BirthdayModal from "../../layouts/components/BirthdayModal";
import EmployeeClarificationModal from "../../layouts/components/EmployeeClarificationModal";
import OverviewTab from "./tabs/OverviewTab";
const RequestsTab = lazy(() => import("./tabs/RequestsTab"));
const AttendanceTab = lazy(() => import("./tabs/AttendanceTab"));
const ProfileTab = lazy(() => import("./tabs/ProfileTab"));
const EmployeePayrollTab = lazy(() => import("./tabs/EmployeePayrollTab"));
const JobOpeningsTab = lazy(() => import("./tabs/JobOpeningsTab"));
import DashboardHeaderActions from "./components/DashboardHeaderActions";
import NotificationsPanel from "./components/NotificationsPanel";
import { BookLoader } from "../../components/ui/Spinner";
import { ConfirmDialog } from "../../components/ui/Modal/ConfirmDialog";
import { evaluationService, initializeYearlyDailyRecords } from "../../services/evaluationService";
import { EvaluationCheckOutPromptModal } from "./modals/EvaluationCheckOutPromptModal";

const BASE_URL = `${API_URL}/api`;

const isHalfDayLeave = (totalDays: any) => Number(totalDays) <= 0.5;

const checkShiftLock = (_shiftName: string) => {
  return { isLocked: false, timeLabel: "" };
};

const NewHireTab: React.FC<{ employees: any[] }> = ({ employees }) => {
  const newJoiners = React.useMemo(() => {
    return employees.filter(emp => {
      if (!emp.joining_date) return false;
      const joinDate = new Date(emp.joining_date);
      const today = new Date();
      const diffTime = today.getTime() - joinDate.getTime();
      const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      // Show new hires only for 30 days from joining date
      return diffDays >= 0 && diffDays <= 30 && (emp.status || "").toLowerCase() !== "inactive";
    }).sort((a, b) => new Date(b.joining_date).getTime() - new Date(a.joining_date).getTime());
  }, [employees]);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
      {newJoiners.length === 0 ? (
        <div className="col-span-full text-center py-12 bg-white rounded-2xl border border-neutral-200 shadow-sm">
          <span className="text-4xl">👋</span>
          <p className="mt-4 text-neutral-500 font-medium">No new joiners in the last 30 days.</p>
        </div>
      ) : (
        newJoiners.map((emp) => {
          const joinDate = new Date(emp.joining_date);
          const formattedJoinDate = joinDate.toLocaleDateString("en-IN", { month: "short", day: "numeric" });
          const today = new Date();
          const diffDays = Math.floor((today.getTime() - joinDate.getTime()) / (1000 * 60 * 60 * 24));
          const initials = `${(emp.first_name || "").charAt(0)}${(emp.last_name || "").charAt(0)}`.toUpperCase();

          return (
            <div
              key={emp.id}
              className="relative p-6 bg-white rounded-2xl border border-neutral-200 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-md flex flex-col justify-between"
              style={{ minHeight: "150px" }}
            >
              <div>
                <div className="flex items-center justify-between mb-4">
                  {/* Avatar / Profile Pic */}
                  <img
                    src={getProfileImageUrl(emp.profile_image, emp.employee_id)}
                    alt={`${emp.first_name} ${emp.last_name}`}
                    className="w-12 h-12 rounded-2xl object-cover border border-neutral-100 bg-neutral-50"
                    onError={(e) => {
                      e.currentTarget.src = "/default-avatar.png";
                    }}
                  />
                  {/* Days Joined Badge */}
                  <span className="bg-neutral-50 text-neutral-600 border border-neutral-100 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wide">
                    Day {diffDays}
                  </span>
                </div>

                {/* Name & Designation */}
                <h3 className="text-base font-bold text-neutral-800 mb-1">{emp.first_name} {emp.last_name}</h3>
                <p className="text-sm font-semibold text-neutral-500 mb-4">{emp.designation || "N/A"}</p>
              </div>

              {/* Department & Joining Date Badges */}
              <div className="flex items-center gap-3 flex-wrap">
                <span className="inline-flex items-center rounded-lg bg-blue-50 px-2.5 py-1 text-xs font-bold text-blue-700 border border-blue-100">
                  {emp.department || "N/A"}
                </span>
                <span className="inline-flex items-center gap-1.5 text-xs text-neutral-500 font-semibold">
                  <CalendarDaysIcon className="w-4 h-4 text-neutral-400" />
                  {formattedJoinDate}
                </span>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
};

const containerVariants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { staggerChildren: 0.1 } },
};

const itemVariants = {
  hidden: { y: 20, opacity: 0 },
  visible: { y: 0, opacity: 1, transition: { type: "spring", stiffness: 100 } },
};

const tabs = [
  { id: "overview", label: "Overview", icon: HomeIcon },
  { id: "requests", label: "My Requests", icon: CalendarDaysIcon },
  { id: "attendance", label: "Attendance", icon: ClockIcon },
  { id: "payroll", label: "Payroll", icon: BanknotesIcon },
  { id: "job-openings", label: "Job Openings", icon: BriefcaseIcon },
  { id: "new-hire", label: "New Hire", icon: SparklesIcon },
  { id: "profile", label: "Profile", icon: UserCircleIcon },
];

const EmployeeDashboardPage: React.FC = () => {
  const { user } = useAuthStore();
  const userId = localStorage.getItem("user_id") || (user ? String(user.id) : "");
  const location = useLocation();
  const navigate = useNavigate();
  const queryParams = new URLSearchParams(location.search);
  const initialTab = queryParams.get("tab") || "overview";
  const [activeTab, setActiveTab] = useState(initialTab === "evaluation" ? "overview" : initialTab);

  useEffect(() => {
    if (queryParams.get("tab") === "evaluation") {
      navigate("/evaluation", { replace: true });
    }
  }, [location.search, navigate]);

  // Blinking notification states for new unseen job openings
  const [hasNewJobOpenings, setHasNewJobOpenings] = useState(false);

  // Check for unseen job openings
  useEffect(() => {
    const checkNewJobOpenings = async () => {
      try {
        const response = await fetch(`${BASE_URL}/communications/job-openings`);
        const data = await response.json();
        if (data.success && data.job_openings) {
          const jobs: any[] = data.job_openings;
          
          const localKey = `seen_job_ids_${userId}`;
          const seenIdsRaw = localStorage.getItem(localKey);
          const seenIds: string[] = seenIdsRaw ? JSON.parse(seenIdsRaw) : [];
          
          const hasUnseen = jobs.some(job => !seenIds.includes(String(job.id)));
          setHasNewJobOpenings(hasUnseen);
        }
      } catch (err) {
        console.error("Error checking new job openings:", err);
      }
    };
    if (userId) {
      checkNewJobOpenings();
    }
  }, [userId, activeTab]); // Include activeTab to re-verify if jobs are created or seen

  // Mark all job openings as seen when entering the tab
  useEffect(() => {
    if (activeTab === "job-openings" && userId) {
      const markJobsAsSeen = async () => {
        try {
          const response = await fetch(`${BASE_URL}/communications/job-openings`);
          const data = await response.json();
          if (data.success && data.job_openings) {
            const jobs: any[] = data.job_openings;
            const jobIds = jobs.map(job => String(job.id));
            
            const localKey = `seen_job_ids_${userId}`;
            localStorage.setItem(localKey, JSON.stringify(jobIds));
            setHasNewJobOpenings(false);
          }
        } catch (err) {
          console.error("Error marking jobs as seen:", err);
        }
      };
      markJobsAsSeen();
    }
  }, [activeTab, userId]);

  useEffect(() => {
    const tab = new URLSearchParams(location.search).get("tab");
    if (tab) {
      setActiveTab(tab);
    } else {
      setActiveTab("overview");
    }
  }, [location.search]);

  // Employee & data state (hydrate immediately from SWR cache when available)
  const initialCachedEmps = useMemo(() => getCachedEmployeesSync(), []);
  const [employees, setEmployees] = useState<any[]>(initialCachedEmps);
  const [leaveRequests, setLeaveRequests] = useState<any[]>([]);
  const [attendanceData, setAttendanceData] = useState<Attendance[]>([]);
  const [shiftRequests, setShiftRequests] = useState<any[]>([]);
  const [managerShiftRequests, setManagerShiftRequests] = useState<any[]>([]);
  const [showCheckInShiftModal, setShowCheckInShiftModal] = useState(false);
  const [selectedCheckInShift, setSelectedCheckInShift] = useState("General Shift");

  const currentEmployee = Array.isArray(employees)
    ? employees.find((emp: any) => Number(emp.user_id) === Number(user?.id))
    : null;
  const managerName =
    `${currentEmployee?.first_name || ""} ${currentEmployee?.last_name || ""}`
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

  const checkManagerMatch = (reportingManager: string | null | undefined) => {
    if (!reportingManager) return false;
    const repManagerClean = reportingManager.replace(/\s+/g, " ").trim().toLowerCase();

    // Exact match
    if (repManagerClean === managerName) return true;

    // Check if reporting manager is just a single name (first name)
    const repManagerParts = repManagerClean.split(/\s+/);
    const loggedManagerParts = managerName.split(/\s+/);

    if (repManagerParts.length === 1 && loggedManagerParts.length > 0) {
      if (loggedManagerParts[0] === repManagerParts[0]) return true;
    }

    if (loggedManagerParts.length === 1 && repManagerParts.length > 0) {
      if (repManagerParts[0] === loggedManagerParts[0]) return true;
    }

    return false;
  };

  const canApprove = ["admin", "manager", "hr"].includes(
    (user?.access_level || user?.role || "").toLowerCase()
  );

  const pendingShiftCount = canApprove
    ? managerShiftRequests.filter(
      (shift: any) =>
        checkManagerMatch(shift.reporting_manager) &&
        shift.status === "Pending"
    ).length
    : 0;

  // Attendance/timer state
  const [isCheckedIn, setIsCheckedIn] = useState(false);
  const [checkInTime, setCheckInTime] = useState<Date | null>(null);
  const [timer, setTimer] = useState("00:00:00");
  const [lunchTimer, setLunchTimer] = useState("");
  const [teaTimer, setTeaTimer] = useState("");
  const [isLunchBreak, setIsLunchBreak] = useState(false);
  const [isTeaBreak, setIsTeaBreak] = useState(false);
  const [lunchStartTime, setLunchStartTime] = useState<Date | null>(null);
  const [teaStartTime, setTeaStartTime] = useState<Date | null>(null);
  const [totalLunchSeconds, setTotalLunchSeconds] = useState(0);
  const [totalTeaSeconds, setTotalTeaSeconds] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [pausedStartTime, setPausedStartTime] = useState<Date | null>(null);
  const [totalPausedSeconds, setTotalPausedSeconds] = useState(0);
  const [pausedTimer, setPausedTimer] = useState("");
  const [todayAttendanceSummary, setTodayAttendanceSummary] = useState<{
    date: string;
    timer: string;
    totalLunchSeconds: number;
    totalTeaSeconds: number;
  } | null>(null);
  const [hasCheckedOutToday, setHasCheckedOutToday] = useState(false);
  const [shiftDate, setShiftDate] = useState("");
  const [isPageLoading, setIsPageLoading] = useState(() => initialCachedEmps.length === 0);
  const [isRefreshing, setIsRefreshing] = useState(() => initialCachedEmps.length > 0);
  const [isActionLoading, setIsActionLoading] = useState(false);
  const [wantsToChangeMode, setWantsToChangeMode] = useState(false);
  const [wagesConfirmData, setWagesConfirmData] = useState<{ isOpen: boolean; reason: string } | null>(null);
  const [selectedWorkModeOpt, setSelectedWorkModeOpt] = useState<"Office" | "WFH" | "Hybrid" | "Flexible">("Office");
  // Modal state
  const [pendingClarifications, setPendingClarifications] = useState<any[]>([]);
  const [confirmModal, setConfirmModal] = useState(false);
  const [pendingEvalPrompt, setPendingEvalPrompt] = useState<{
    isOpen: boolean;
    type?: 'employee_eval' | 'manager_metrics_setup';
    periodName: string;
    dueDateText: string;
    isPreWeekoff: boolean;
    canCheckOutAnyway?: boolean;
    targetWeek?: number;
  } | null>(null);
  const [showNotificationsPanel, setShowNotificationsPanel] = useState(false);
  const [birthdayEmployees, setBirthdayEmployees] = useState<any[]>([]);
  const [anniversaryEmployees, setAnniversaryEmployees] = useState<any[]>([]);
  const [birthdayModal, setBirthdayModal] = useState<boolean>(false);
  const [popup, setPopup] = useState({
    show: false,
    type: "success",
    title: "",
    message: "",
  });

  // AI Typewriter for Welcome greeting
  const firstName = (user?.full_name || '').split(' ')[0] || 'User';
  const welcomeText = `👋 Welcome, ${firstName}!`;
  const [welcomeTyped, setWelcomeTyped] = useState("");
  const [welcomeDeleting, setWelcomeDeleting] = useState(false);
  const [welcomePaused, setWelcomePaused] = useState(false);
  useEffect(() => {
    if (welcomePaused) return;
    const speed = welcomeDeleting ? 55 : 100;
    const timeout = setTimeout(() => {
      setWelcomeTyped(prev => {
        if (!welcomeDeleting) {
          const next = welcomeText.slice(0, prev.length + 1);
          if (next === welcomeText) {
            setWelcomePaused(true);
            setTimeout(() => { setWelcomeDeleting(true); setWelcomePaused(false); }, 2500);
          }
          return next;
        } else {
          const next = welcomeText.slice(0, prev.length - 1);
          if (next === "") {
            setWelcomePaused(true);
            setTimeout(() => { setWelcomeDeleting(false); setWelcomePaused(false); }, 600);
          }
          return next;
        }
      });
    }, speed);
    return () => clearTimeout(timeout);
  }, [welcomeTyped, welcomeDeleting, welcomePaused, welcomeText]);

  const loadPendingClarifications = async () => {
    if (!user?.id) return;
    try {
      const res = await fetch(`${BASE_URL}/attendance/pending-clarifications/${user.id}`);
      const data = await res.json();
      setPendingClarifications(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error("Failed to fetch pending clarifications", err);
    }
  };

  useEffect(() => {
    loadPendingClarifications();

    const handleClarificationAttendanceUpdate = (payload: any) => {
      if (payload?.user_id && Number(payload.user_id) !== Number(user?.id)) return;
      loadPendingClarifications();
    };
    socket.on("attendance_update", handleClarificationAttendanceUpdate);

    return () => {
      socket.off("attendance_update", handleClarificationAttendanceUpdate);
    };
  }, [user?.id]);



  const isMyAnniversary = anniversaryEmployees.some(
    (emp: any) => Number(emp.user_id) === Number(user?.id) && Number(emp.years_completed) >= 1
  );
  const isMyBirthday = birthdayEmployees.some(
    (emp: any) => Number(emp.user_id) === Number(user?.id),
  );


  const approvalLeaves = canApprove
    ? leaveRequests.filter(
      (leave: any) => checkManagerMatch(leave.reporting_manager),
    )
    : [];
  const totalBalance =
    (currentEmployee?.sick_leave || 0) +
    (currentEmployee?.casual_leave || 0) +
    (currentEmployee?.privilege_leave || 0);
  const pendingLeaveCount = canApprove
    ? approvalLeaves.filter(
      (leave: any) => leave.status === "Pending"
    ).length
    : 0;

  // Check if today is an approved leave day for the current employee
  const isOnApprovedLeaveToday = (() => {
    if (!currentEmployee || !leaveRequests.length) return false;
    const todayStr = new Date().toISOString().split("T")[0];
    const todayDate = new Date(todayStr);
    return leaveRequests.some((leave: any) => {
      if (leave.status !== "Approved") return false;

if (leave.request_type !== "Leave") return false;

// Do NOT block check-in for half-day leave
if (isHalfDayLeave(leave.total_days)) return false;
      // Match by employee_id (stored as string in DB)
      const leaveEmpId = String(leave.employee_id || "");
      if (leaveEmpId !== String(currentEmployee.employee_id)) return false;
      if (!leave.from_date || !leave.to_date) return false;
      const from = new Date(leave.from_date);
      const to = new Date(leave.to_date);
      const isCancelled = leave.cancelled_dates?.includes(todayStr);
      return todayDate >= from && todayDate <= to && !isCancelled;
    });
  })();

  // Check if today is an approved shift change day for the current employee
  const isShiftChangedToday = (() => {
    if (!currentEmployee || !shiftRequests.length) return false;
    const todayStr = new Date().toLocaleDateString("en-CA");
    return shiftRequests.some((shift: any) => {
      if (String(shift.employee_id) !== String(currentEmployee.employee_id)) return false;
      if (shift.status !== "Approved") return false;
      return todayStr >= shift.from_date && todayStr <= shift.to_date;
    });
  })();

  const cleanShiftName = (shift?: string): string => {
    if (!shift) return "General Shift";
    return shift.replace(/\s*\((?:Office|WFH)\)/gi, "").trim();
  };

  const todayActiveShift = (() => {
    if (!currentEmployee) return "General Shift";
    const todayStr = new Date().toLocaleDateString("en-CA");
    const approvedShift = shiftRequests.find((shift: any) => {
      if (String(shift.employee_id) !== String(currentEmployee.employee_id)) return false;
      if (shift.status !== "Approved") return false;
      return todayStr >= shift.from_date && todayStr <= shift.to_date;
    });
    const rawShift = approvedShift ? approvedShift.requested_shift : (currentEmployee.shift_timing || "General Shift");
    return cleanShiftName(rawShift);
  })();

  const todayActiveWorkMode = (() => {
    if (!currentEmployee) return "Office";
    const todayStr = new Date().toLocaleDateString("en-CA");
    const approvedRequest = shiftRequests.find((shift: any) => {
      if (String(shift.employee_id) !== String(currentEmployee.employee_id)) return false;
      if (shift.status !== "Approved") return false;
      return todayStr >= shift.from_date && todayStr <= shift.to_date;
    });
    if (approvedRequest) {
      if (approvedRequest.request_type === "WFH") return "WFH";
      if (approvedRequest.request_type === "Office") return "Office";
      if (approvedRequest.requested_work_mode) return approvedRequest.requested_work_mode;
    }
    return currentEmployee.work_mode || "Office";
  })();

  const shiftLockStatus = (() => {
    if (isCheckedIn) return { isLocked: false, label: "", timeLabel: "" };
    const { isLocked, timeLabel } = checkShiftLock(todayActiveShift);
    const formattedShift = (todayActiveShift || "").split(" ").map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
    const label = isLocked ? `${formattedShift} Locked` : "";
    return { isLocked, label, timeLabel };
  })();

  const getTodayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  const formatSeconds = (seconds: number) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  };

  const parseTimeString = (timeStr: string) => {
    if (!timeStr) return new Date();
    if (timeStr.includes("-") && timeStr.includes(":")) {
      const isoStr = timeStr.replace(" ", "T");
      const match = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)$/);
      if (match) {
        return new Date(
          parseInt(match[1], 10),
          parseInt(match[2], 10) - 1,
          parseInt(match[3], 10),
          parseInt(match[4], 10),
          parseInt(match[5], 10),
          parseFloat(match[6])
        );
      }
      return new Date(isoStr);
    }
    if (timeStr.includes("T") || timeStr.includes("-")) {
      return new Date(timeStr);
    }
    const d = new Date();
    const match = timeStr.match(/^(\d+):(\d+)(?::(\d+))?\s*(AM|PM)?$/i);
    if (match) {
      let hours = parseInt(match[1], 10);
      const minutes = parseInt(match[2], 10);
      const seconds = match[3] ? parseInt(match[3], 10) : 0;
      const ampm = match[4];
      if (ampm) {
        if (ampm.toUpperCase() === "PM" && hours < 12) {
          hours += 12;
        } else if (ampm.toUpperCase() === "AM" && hours === 12) {
          hours = 0;
        }
      }
      d.setHours(hours, minutes, seconds, 0);
      return d;
    }
    return new Date();
  };

  const loadTodayAttendanceSummary = (userId: string) => {
    try {
      const summaryJson = localStorage.getItem(`todayAttendanceSummary_${userId}`);
      if (!summaryJson) return null;
      const summary = JSON.parse(summaryJson);
      if (summary?.date === getTodayKey()) {
        return summary;
      }
      localStorage.removeItem(`todayAttendanceSummary_${userId}`);
      return null;
    } catch {
      localStorage.removeItem(`todayAttendanceSummary_${userId}`);
      return null;
    }
  };

  const saveTodayAttendanceSummary = (
    userId: string,
    summary: {
      date: string;
      timer: string;
      totalLunchSeconds: number;
      totalTeaSeconds: number;
    },
  ) => {
    localStorage.setItem(`todayAttendanceSummary_${userId}`, JSON.stringify(summary));
  };

  const clearTodayAttendanceSummary = (userId: string) => {
    localStorage.removeItem(`todayAttendanceSummary_${userId}`);
    setTodayAttendanceSummary(null);
  };

  // --- API Calls ---

  const fetchTodayAnniversaries = async () => {
    try {
      const senderId = localStorage.getItem("employee_id");
      const url = senderId
        ? `${BASE_URL}/work-anniversary/today?sender_id=${senderId}`
        : `${BASE_URL}/work-anniversary/today`;
      const res = await fetch(url);
      if (!res.ok) throw new Error("Failed to load work anniversaries");
      const data = await res.json();
      const validEmps = Array.isArray(data.employees)
        ? data.employees.filter((e: any) => Number(e.years_completed) >= 1)
        : [];
      setAnniversaryEmployees(validEmps);
    } catch (err) {
      setAnniversaryEmployees([]);
    }
  };

  const fetchTodayBirthdays = async () => {
    try {
      const senderId = localStorage.getItem("employee_id");
      const url = senderId
        ? `${BASE_URL}/employees/birthdays/today?sender_id=${senderId}`
        : `${BASE_URL}/employees/birthdays/today`;
      const res = await fetch(url);
      if (!res.ok) throw new Error("Failed to load birthdays");
      const data = await res.json();
      setBirthdayEmployees(Array.isArray(data) ? data : []);
    } catch (err) {
      setBirthdayEmployees([]);
    }
  };

  const loadLeaves = async () => {
    try {
      const res = await fetchWithTimeout(`${BASE_URL}/leaves/`);
      const data = await res.json();
      setLeaveRequests(Array.isArray(data) ? data : []);
    } catch (err) {
    }
  };


  const loadShiftRequests = async () => {
    if (!currentEmployee?.user_id) return;
    try {
      const res = await fetch(
        `${BASE_URL}/shifts/employee/${currentEmployee.employee_id}`,
      );
      const data = await res.json();
      setShiftRequests(Array.isArray(data) ? data : []);
    } catch (err) {
    }
  };

  const loadManagerShiftRequests = async () => {

    if (!currentEmployee) {
      return;
    }

    try {

      const managerName =
        `${currentEmployee.first_name} ${currentEmployee.last_name}`.trim();


      const url =
        `${BASE_URL}/shifts/approvals/${encodeURIComponent(managerName)}`;


      const res = await fetch(url);

      if (!res.ok) {
        console.error("Failed to fetch approval requests");
        setManagerShiftRequests([]);
        return;
      }

      const data = await res.json();


      setManagerShiftRequests(
        Array.isArray(data) ? data : []
      );

    } catch (err) {

      console.error("Load Manager Shift Requests Error:", err);

      setManagerShiftRequests([]);

    }

  };


  const publicIpCacheRef = useRef<{ ip: string | null; ts: number }>({ ip: null, ts: 0 });
  const publicIpInFlightRef = useRef<Promise<string | null> | null>(null);

  const getClientPublicIp = async (): Promise<string | null> => {
    const now = Date.now();
    if (publicIpCacheRef.current.ip && now - publicIpCacheRef.current.ts < 30_000) {
      return publicIpCacheRef.current.ip;
    }
    if (publicIpInFlightRef.current) {
      return publicIpInFlightRef.current;
    }
    const req = (async () => {
      try {
        const res = await fetchWithTimeout("https://api.ipify.org?format=json", {}, 1500);
        if (res.ok) {
          const data = await res.json();
          const ip = data.ip || null;
          if (ip) {
            publicIpCacheRef.current = { ip, ts: Date.now() };
          }
          return ip;
        }
      } catch (e) {
        console.warn("Failed to fetch public IP (timeout/error)", e);
      } finally {
        publicIpInFlightRef.current = null;
      }
      return null;
    })();
    publicIpInFlightRef.current = req;
    return req;
  };

  // --- Attendance Handlers ---
  const handleCheckIn = async (selectedShift?: string) => {
    setIsActionLoading(true);
    try {
      const userId = localStorage.getItem("user_id");
      if (!userId) {
        toast.error("Unable to identify current user.");
        return;
      }
      const clientIp = await getClientPublicIp();
      const response = await fetch(`${BASE_URL}/attendance/checkin`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localStorage.getItem("token")}`,
        },
        body: JSON.stringify({ user_id: Number(userId), client_ip: clientIp }),
      });
      const data = await response.json();
      if (!data.success) {
        toast.error(data.message || data.error || "Check In Failed");
        return;
      }
      toast.success(data.message || "You have checked in successfully.");
      const nowIso = new Date().toISOString();
      localStorage.setItem(`checkInTime_${userId}`, nowIso);
      localStorage.setItem(`checkInDate_${userId}`, getTodayKey());
      clearTodayAttendanceSummary(userId);
      setIsCheckedIn(true);
      setCheckInTime(new Date());
      const attendanceResponse = await fetch(
        `${BASE_URL}/attendance/history/${userId}`,
      );
      const attendanceHistory = await attendanceResponse.json();
      setAttendanceData(attendanceHistory);
    } catch (error) {
      toast.error("Something went wrong while checking in.");
    } finally {
      setIsActionLoading(false);
    }
  };  const getAvailableShifts = () => {
    const shifts = [
      { name: "General Shift", time: "09:00 AM - 06:00 PM" },
      { name: "First Shift", time: "07:00 AM - 04:00 PM" },
      { name: "Second Shift", time: "12:00 PM - 09:00 PM" },
    ];
    const now = new Date();
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();

    const isPast9AM = currentHour > 9 || (currentHour === 9 && currentMinute >= 0);
    const isPast12PM = currentHour >= 12;

    return shifts.filter((s) => {
      if (s.name === "First Shift" && isPast9AM) return false;
      if (s.name === "General Shift" && isPast12PM) return false;
      return true;
    });
  };

  const proceedToCheckInModal = () => {
    const isCurrentlyWFH = todayActiveWorkMode === "WFH";
    const isCurrentlyHybrid = todayActiveWorkMode === "Hybrid";
    const isCurrentlyFlexible = todayActiveWorkMode === "Flexible";

    if (isCurrentlyHybrid) {
      setSelectedWorkModeOpt("Hybrid");
    } else if (isCurrentlyFlexible) {
      setSelectedWorkModeOpt("Flexible");
    } else {
      setSelectedWorkModeOpt(isCurrentlyWFH ? "WFH" : "Office");
    }

    const available = getAvailableShifts();
    const preferred = cleanShiftName(todayActiveShift || "General Shift");
    const hasPreferred = available.some(s => s.name.toLowerCase() === preferred.toLowerCase());
    setSelectedCheckInShift(hasPreferred ? preferred : (available[0]?.name || "Second Shift"));

    setShowCheckInShiftModal(true);
  };

  const handleWagesConfirm = async () => {
    if (!wagesConfirmData) return;
    const reason = wagesConfirmData.reason;
    setWagesConfirmData(null);

    setIsActionLoading(true);
    try {
      const todayStr = getTodayKey();
      const userStr = localStorage.getItem("user");
      const userObj = userStr ? JSON.parse(userStr) : {};
      
      const payload = {
        employee_id: currentEmployee?.employee_id || localStorage.getItem("employee_id"),
        employee_name: currentEmployee ? `${currentEmployee.first_name} ${currentEmployee.last_name}` : userObj.name || "Employee",
        current_shift: currentEmployee?.shift_timing || "General Shift",
        requested_shift: currentEmployee?.shift_timing || "General Shift",
        current_work_mode: currentEmployee?.work_mode || "Office",
        requested_work_mode: currentEmployee?.work_mode || "Office",
        request_type: "One Day Wages",
        from_date: todayStr,
        to_date: todayStr,
        reporting_manager: currentEmployee?.reporting_manager || "Admin",
        reason: `Worked on ${reason}`
      };

      const shiftRes = await fetch(`${BASE_URL}/shifts/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${localStorage.getItem("token")}`
        },
        body: JSON.stringify(payload)
      });
      const shiftData = await shiftRes.json();
      if (shiftRes.ok) {
        toast.success("One Day Wages request submitted for manager approval.");
        loadManagerShiftRequests();
      } else {
        toast.error(shiftData.message || "Failed to submit One Day Wages request");
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsActionLoading(false);
      proceedToCheckInModal();
    }
  };

  const handleWagesCancel = () => {
    setWagesConfirmData(null);
    proceedToCheckInModal();
  };

  const handleWagesClose = () => {
    setWagesConfirmData(null);
  };

  const handleCheckInClick = async () => {
    setWantsToChangeMode(false);
    proceedToCheckInModal();
  };

  const handleConfirmCheckInShift = async (directMode?: "WFH" | "Office") => {
    setShowCheckInShiftModal(false);
    setIsActionLoading(true);

    const empMode = (currentEmployee?.work_mode || "").toLowerCase();
    const isHybrid = empMode === "hybrid";
    const isFlexible = empMode === "flexible" || empMode === "pm";

    const targetShift = cleanShiftName(selectedCheckInShift);

    // Flexible mode check-in: Automatically approved immediately, no manager request sent
    if (isFlexible) {
      try {
        if (!currentEmployee) {
          toast.error("Employee details not found");
          return;
        }

        const todayStr = new Date().toLocaleDateString("en-CA");
        const targetWorkMode = directMode || (wantsToChangeMode ? "WFH" : (currentEmployee?.work_mode || "Flexible"));

        const payload = {
          employee_id: currentEmployee.employee_id,
          employee_name: `${currentEmployee.first_name} ${currentEmployee.last_name}`,
          current_shift: todayActiveShift || targetShift,
          requested_shift: targetShift,
          current_work_mode: todayActiveWorkMode || currentEmployee.work_mode || "Flexible",
          requested_work_mode: targetWorkMode,
          request_type: targetWorkMode === "WFH" ? "WFH" : "Shift",
          from_date: todayStr,
          to_date: todayStr,
          reporting_manager: currentEmployee.reporting_manager || "Admin",
          reason: `Flexible mode check-in (${targetWorkMode}).`,
          auto_approve: true,
        };

        const response = await fetch(`${BASE_URL}/shifts/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        const data = await response.json();
        if (!response.ok) {
          toast.error(data.message || "Failed to confirm attendance mode.");
          return;
        }

        toast.success(`Checked in under Flexible Mode (${targetWorkMode} - ${targetShift}).`);
        loadShiftRequests();

        await handleCheckIn(targetShift);
      } catch (err) {
        console.error(err);
        toast.error("Error setting flexible attendance mode.");
      } finally {
        setIsActionLoading(false);
      }
      return;
    }

    const shouldProcessChange = true;

    if (!shouldProcessChange) {
      try {
        const activeShift = todayActiveShift || "General Shift";
        await handleCheckIn(activeShift);
      } catch (err) {
        console.error(err);
        toast.error("Error setting shift timing.");
      } finally {
        setIsActionLoading(false);
      }
      return;
    }

    const isShiftChanged = targetShift.toLowerCase() !== cleanShiftName(todayActiveShift).toLowerCase();
    
    const targetWorkMode = isHybrid && wantsToChangeMode ? selectedWorkModeOpt : (todayActiveWorkMode || currentEmployee?.work_mode || "Office");
    const isWorkModeChanged = isHybrid && wantsToChangeMode && (targetWorkMode.trim().toLowerCase() !== todayActiveWorkMode.trim().toLowerCase());

    try {
      if (isShiftChanged || isWorkModeChanged) {
        if (!currentEmployee) {
          toast.error("Employee details not found");
          return;
        }

        const todayStr = new Date().toLocaleDateString("en-CA");

        const payload = {
          employee_id: currentEmployee.employee_id,
          employee_name: `${currentEmployee.first_name} ${currentEmployee.last_name}`,
          current_shift: todayActiveShift,
          requested_shift: targetShift,
          current_work_mode: todayActiveWorkMode,
          requested_work_mode: targetWorkMode,
          request_type: (isHybrid && wantsToChangeMode && targetWorkMode === "WFH") ? "WFH" : "Shift",
          from_date: todayStr,
          to_date: todayStr,
          reporting_manager: currentEmployee.reporting_manager || "Admin",
          reason: "Requested via Check-In for today.",
          status: "Approved"
        };

        const response = await fetch(`${BASE_URL}/shifts/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        const data = await response.json();
        if (!response.ok) {
          toast.error(data.message || "Failed to save shift details.");
          return;
        }

        toast.success(`Today's mode changed to ${targetShift}.`);
        loadShiftRequests();
        loadManagerShiftRequests();

        await handleCheckIn(targetShift);
      } else {
        await handleCheckIn(targetShift);
      }
    } catch (err) {
      console.error(err);
      toast.error("Error setting shift timing.");
    } finally {
      setIsActionLoading(false);
    }
  };

  const checkPendingEvaluationBeforeCheckout = async () => {
    try {
      // Pre-warm public IP lookup in parallel so confirmation checkout does not wait on external DNS/TLS
      void getClientPublicIp();
      const todayForHolidays = new Date();
      const tokenForHolidays = localStorage.getItem('token');

      const [dbEmpsRes, holidaysRes] = await Promise.all([
        evaluationService.fetchDBEmployees().catch(() => [] as any[]),
        fetchWithTimeout(
          `${BASE_URL}/employee/holidays?month=${todayForHolidays.getMonth() + 1}&year=${todayForHolidays.getFullYear()}`,
          { headers: tokenForHolidays ? { Authorization: `Bearer ${tokenForHolidays}` } : {} },
          5000,
        )
          .then(async (hRes) => {
            if (!hRes.ok) return [] as any[];
            const hData = await hRes.json();
            return Array.isArray(hData?.current_month_schedule) ? hData.current_month_schedule : [];
          })
          .catch(() => [] as any[]),
      ]);

      let dbEmps: any[] = Array.isArray(dbEmpsRes) ? dbEmpsRes : [];
      if (dbEmps.length === 0) {
        dbEmps = Array.isArray(employees) && employees.length > 0 ? employees : [];
      }
      const holidaysList: any[] = holidaysRes;

      const clean = (v: any) => String(v || '').trim().toLowerCase().replace(/^emp-?/i, '');

      // Resolve the logged-in user in DB strictly by user_id first, then email, then employee_id
      const currentUserId = clean(user?.id || localStorage.getItem("user_id"));
      const uEmail = String(user?.email || '').trim().toLowerCase();
      const currentDbUser = dbEmps.find((e: any) => {
        if (currentUserId && clean(e.user_id) === currentUserId) return true;
        if (uEmail) {
          const eEmail = String(e.email || e.work_email || '').trim().toLowerCase();
          if (eEmail && eEmail === uEmail) return true;
        }
        const eEmpId = clean(e.employee_id);
        const uEmpId = clean(user?.employee_id || (user as any)?.emp_id);
        return Boolean(uEmpId && eEmpId === uEmpId);
      }) || currentEmployee;

      // Auto-correct stale numeric employee DB id in localStorage if needed
      if (currentDbUser?.employee_id && localStorage.getItem("employee_id") !== String(currentDbUser.employee_id)) {
        localStorage.setItem("employee_id", String(currentDbUser.employee_id));
      }

      // Canonical employee_id strictly for Evaluation (E2R) matching — prefer verified DB employee_id
      const canonicalEmpId = clean(currentDbUser?.employee_id || currentEmployee?.employee_id);
      const myEvalEmpIds = canonicalEmpId
        ? [canonicalEmpId]
        : [
            clean(user?.employee_id),
            clean((user as any)?.emp_id),
            clean((user as any)?.employeeId),
            clean(localStorage.getItem("employee_id")),
          ].filter(Boolean);

      const myIds = [...myEvalEmpIds].filter(Boolean);

      const myNames = [
        user?.full_name,
        (user as any)?.name,
        (user as any)?.full_name,
        currentDbUser ? `${currentDbUser.first_name || ''} ${currentDbUser.last_name || ''}`.trim() : '',
        currentEmployee ? `${currentEmployee.first_name || ''} ${currentEmployee.last_name || ''}`.trim() : '',
        (user as any)?.username,
        currentDbUser?.username,
        currentEmployee?.username,
      ].filter(Boolean).map(n => String(n).toLowerCase().trim().replace(/\s+/g, ' '));

      const isEmployeeActive = (emp: any) => {
        if (!emp) return false;
        if (emp.is_active === false || emp.is_active === 'false' || emp.is_active === 0 || emp.is_active === '0') {
          return false;
        }
        const st = String(emp.status || emp.employee_status || '').trim().toLowerCase();
        if (st === 'inactive' || st === 'deactive' || st === 'deactivated' || st === 'disabled') {
          return false;
        }
        return true;
      };

      const isMatchLoggedInManager = (mgrRef: string, mgrId: string) => {
        if (mgrId) {
          const cleanId = clean(mgrId);
          // reporting_manager_id / team_lead_id are employee_id badge codes, NOT DB primary keys (employees.id / users.id)
          if (myEvalEmpIds.includes(cleanId)) return true;
        }
        if (mgrRef) {
          const cleanRef = mgrRef.replace(/\s*\(\w+\)\s*$/, '').replace(/\./g, '').trim().toLowerCase().replace(/\s+/g, ' ');
          const matched = myNames.some(name => {
            if (!name) return false;
            const cleanName = name.replace(/\s*\(\w+\)\s*$/, '').replace(/\./g, '').trim().toLowerCase().replace(/\s+/g, ' ');
            if (cleanRef === cleanName || cleanRef.includes(cleanName) || cleanName.includes(cleanRef)) return true;
            const refParts = cleanRef.split(/\s+/).filter(p => p.length >= 3);
            const nameParts = cleanName.split(/\s+/).filter(p => p.length >= 3);
            if (refParts.length >= 2 && refParts.every(p => cleanName.includes(p))) return true;
            if (nameParts.length >= 2 && nameParts.every(p => cleanRef.includes(p))) return true;
            return false;
          });
          if (matched) return true;
        }
        return false;
      };

      const isDirectReport = (emp: any): boolean => {
        if (!emp || !isEmployeeActive(emp)) return false;
        const eId = clean(emp.employee_id);
        if (myEvalEmpIds.includes(eId)) return false;

        const leads: { ref: string; id: string }[] = [
          {
            ref: (emp.reporting_manager || emp.manager_name || '').trim(),
            id: String(emp.reporting_manager_id || emp.manager_id || '').trim()
          },
          {
            ref: (emp.team_lead || emp.lead || '').trim(),
            id: String(emp.team_lead_id || emp.lead_id || '').trim()
          }
        ].filter(item => item.ref || item.id);

        for (const lead of leads) {
          if (isMatchLoggedInManager(lead.ref, lead.id)) return true;
        }
        return false;
      };

      const isTeamLeadEmp = (emp: any): boolean => {
        if (!emp) return false;
        const desig = String(emp.designation || '').toLowerCase();
        const role = String(emp.role || emp.access_level || '').toLowerCase();
        const isLeadText = desig.includes('team lead') || desig.includes('team leader') || desig.includes('lead') || role.includes('team_lead') || role.includes('lead');
        const isMgrText = (desig.includes('manager') && !desig.includes('team leader')) || (role.includes('manager') && !role.includes('team_lead')) || role.includes('admin') || role.includes('service_manager') || role.includes('service manager');
        return isLeadText && !isMgrText;
      };

      const isManagerEmp = (emp: any): boolean => {
        if (!emp) return false;
        const desig = String(emp.designation || '').toLowerCase();
        const role = String(emp.role || emp.access_level || '').toLowerCase();
        return (desig.includes('manager') && !desig.includes('team leader')) ||
          (role.includes('manager') && !role.includes('team_lead')) ||
          role.includes('admin') || role.includes('service_manager');
      };

      const isAssignableSubordinate = (emp: any): boolean => {
        if (!emp || !isEmployeeActive(emp)) return false;
        if (isDirectReport(emp)) return true;

        const leadsToCheck: { ref: string; id: string }[] = [
          {
            ref: (emp.reporting_manager || '').trim().toLowerCase(),
            id: String(emp.reporting_manager_id || emp.manager_id || '').trim()
          },
          {
            ref: (emp.team_lead || emp.lead || '').trim().toLowerCase(),
            id: String(emp.team_lead_id || emp.lead_id || '').trim()
          }
        ].filter(item => item.ref || item.id);

        const visited = new Set<string>();

        for (const lead of leadsToCheck) {
          let currentMgrRef = lead.ref;
          let currentMgrId = lead.id;

          while (currentMgrRef || currentMgrId) {
            const key = `${currentMgrRef}_${currentMgrId}`;
            if (visited.has(key)) break;
            visited.add(key);

            const intermediateMgr = dbEmps.find((e: any) => {
              if (currentMgrId && clean(e.employee_id) === clean(currentMgrId)) return true;
              if (currentMgrRef) {
                const eFullName = `${e.first_name || ''} ${e.last_name || ''}`.trim().toLowerCase();
                const cleanE = eFullName.replace(/\s*\(\w+\)\s*$/, '').replace(/\./g, '').trim();
                const cleanMgr = currentMgrRef.replace(/\s*\(\w+\)\s*$/, '').replace(/\./g, '').trim();
                return cleanE === cleanMgr || (e.username && clean(e.username) === cleanMgr);
              }
              return false;
            });

            if (!intermediateMgr) break;

            if (isDirectReport(intermediateMgr)) {
              if (isTeamLeadEmp(intermediateMgr)) {
                return true;
              }
              return false;
            }

            if (isManagerEmp(intermediateMgr)) {
              break;
            }

            currentMgrRef = (intermediateMgr.reporting_manager || intermediateMgr.team_lead || intermediateMgr.lead || '').trim().toLowerCase();
            currentMgrId = String(intermediateMgr.reporting_manager_id || intermediateMgr.manager_id || intermediateMgr.team_lead_id || intermediateMgr.lead_id || '').trim();
          }
        }

        return false;
      };

      const MONTH_NAMES = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'
      ];

      const today = new Date();
      const localTodayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      const todayStr = today.toISOString().split("T")[0] || localTodayStr;
      const todayDate = today.getDate();
      const todayDay = today.getDay(); // 0=Sun, 1=Mon, ..., 5=Fri, 6=Sat
      const currentMonth = today.getMonth(); // 0-indexed
      const currentYear = today.getFullYear();
      const daysInCurrentMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
      const prevMonth = currentMonth === 0 ? 11 : currentMonth - 1;
      const prevYear = currentMonth === 0 ? currentYear - 1 : currentYear;

      // Manager setup window: Last 8 days of current month OR first 2 days of next month (extra 2 days)
      const isEndCurrentMonth = todayDate >= (daysInCurrentMonth - 7); // e.g. 24th to 31st
      const isEarlyNextMonth = todayDate <= 2; // e.g. 1st to 2nd of next month
      const isManagerSetupWindow = isEndCurrentMonth || isEarlyNextMonth;

      // If in early next month (1st-2nd), target previous month (e.g. Oct); otherwise current month
      const targetEvalMonth = isEarlyNextMonth ? prevMonth : currentMonth;
      const targetEvalYear = isEarlyNextMonth ? prevYear : currentYear;
      const targetPeriodName = `${MONTH_NAMES[targetEvalMonth]} ${targetEvalYear}`;

      // 1. Manager Phase: Check unassigned subordinates during the setup window
      const assignableDirects = dbEmps.filter(e => isAssignableSubordinate(e));

      const scopedEmpIds = [
        ...myEvalEmpIds,
        clean(currentDbUser?.employee_id),
        clean(currentEmployee?.employee_id),
        ...assignableDirects.map((d: any) => clean(d.employee_id)),
      ].filter(Boolean);

      let remoteData: { cycles: any[]; responses: any[] } = { cycles: [], responses: [] };
      try {
        remoteData = await evaluationService.fetchCheckoutEvaluationData(scopedEmpIds);
      } catch (e) {
        remoteData = { cycles: evaluationService.getCycles(), responses: evaluationService.getResponses() };
      }

      const cycles = remoteData.cycles || [];
      const responses = remoteData.responses || [];

      // Strictly verify if Admin has released / assigned an evaluation cycle for this manager / manager's team
      let hasAssignedCycleFromAdmin = false;
      if (assignableDirects.length > 0) {
        const myTeams = [
          clean(currentDbUser?.team),
          clean(currentDbUser?.department),
          clean(currentEmployee?.team),
          clean(currentEmployee?.department),
          clean((user as any)?.team),
          clean((user as any)?.department),
          ...assignableDirects.map((d: any) => clean(d.department)),
          ...assignableDirects.map((d: any) => clean(d.team)),
        ].filter(Boolean);

        const currentMgrFullName = clean(
          user?.full_name ||
          (currentDbUser ? `${currentDbUser.first_name || ''} ${currentDbUser.last_name || ''}` : '') ||
          `${(user as any)?.first_name || ''} ${(user as any)?.last_name || ''}` ||
          (user as any)?.name ||
          ''
        );

        const isDirectManagerOfCycle = (c: any) => {
          if (!c) return false;
          const cMgrIds = (c.managerId || '').split(',').map((s: string) => clean(s)).filter(Boolean);
          if (myIds.some(id => cMgrIds.includes(id))) return true;

          const cycleMgrNames = (c.managerName || '').split(',').map((s: string) => clean(s)).filter(Boolean);
          if (currentMgrFullName && currentMgrFullName.length >= 3) {
            if (cycleMgrNames.some((cn: string) => cn === currentMgrFullName || cn.includes(currentMgrFullName) || currentMgrFullName.includes(cn))) {
              return true;
            }
          }

          // If cycle explicitly targets specific manager(s), do NOT match other managers by team name
          if (cMgrIds.length > 0 || cycleMgrNames.length > 0) {
            return false;
          }

          const cTeam = clean(c.teamName);
          const cTeamId = clean(c.teamId);
          if (myTeams.some(t => t && (t === cTeam || t === cTeamId || cTeam.includes(t)))) {
            return true;
          }

          return false;
        };

        hasAssignedCycleFromAdmin = (cycles || []).some(isDirectManagerOfCycle);
      }

      if (hasAssignedCycleFromAdmin && isManagerSetupWindow && assignableDirects.length > 0) {
        const isMatchEmp = (empId: string, r: any) => {
          if (!empId || !r) return false;
          const cTarget = clean(empId);
          const rCodes = [clean(r.employeeCode), clean(r.employeeId), clean(r.employee_id)].filter(Boolean);
          if (rCodes.includes(cTarget)) return true;

          const dbEmp = dbEmps.find((e: any) => clean(e.employee_id) === cTarget);
          if (dbEmp) {
            const dbCodes = [clean(dbEmp.employee_id)].filter(Boolean);
            if (dbCodes.some(c => rCodes.includes(c))) return true;
            const dbName = `${dbEmp.first_name || ''} ${dbEmp.last_name || ''}`.trim().toLowerCase();
            const rName = String(r.employeeName || r.employee_name || '').trim().toLowerCase();
            if (dbName && rName && (dbName === rName || dbName.replace(/\s*\(\w+\)\s*$/, '').trim() === rName.replace(/\s*\(\w+\)\s*$/, '').trim())) {
              return true;
            }
          }
          return false;
        };

        const getEmpPendingEvaluation = (empId: string) => {
          if (!empId) return null;

          return (responses || []).find((r: any) => {
            if (!isMatchEmp(empId, r)) return false;
            if (r.is_archived || r.status === 'Archived') return false;

            const s = String(r.status || '').toLowerCase().trim();
            const smStatus = String((r as any).service_manager_approve_status || '').toLowerCase().trim();

            const isCompleted =
              s === 'completed' ||
              s === 'sm_final_approval' ||
              (s === 'approved' && r.managerScore != null) ||
              smStatus === 'approved' ||
              (r.managerScore != null &&
                s !== 'manager_review' &&
                s !== 'submitted to manager' &&
                s !== 'submitted' &&
                s !== 'returned_to_manager');

            return !isCompleted;
          });
        };

        const isEmpAlreadyAssignedForPeriod = (empId: string) => {
          if (!empId) return false;

          return (responses || []).some((r: any) => {
            if (!isMatchEmp(empId, r)) return false;
            if (r.is_archived || r.status === 'Archived') return false;

            const mName = (MONTH_NAMES[targetEvalMonth] || '').toLowerCase();
            const yStr = `${targetEvalYear}`;
            const rText = `${r.periodName || ''} ${(r as any).form || ''} ${(r as any).description || ''}`.toLowerCase();
            if (mName && rText.includes(mName) && rText.includes(yStr)) return true;

            const rStart = String((r as any).startDate || (r as any).start_date || (r as any).fromDate || '').split('T')[0];
            const rEnd = String((r as any).endDate || (r as any).end_date || (r as any).toDate || '').split('T')[0];
            if (rStart && rEnd) {
              const targetFirstDay = `${targetEvalYear}-${String(targetEvalMonth + 1).padStart(2, '0')}-01`;
              const targetLastDay = `${targetEvalYear}-${String(targetEvalMonth + 1).padStart(2, '0')}-${String(new Date(targetEvalYear, targetEvalMonth + 1, 0).getDate()).padStart(2, '0')}`;
              if (rStart <= targetLastDay && rEnd >= targetFirstDay) return true;
            }

            return false;
          });
        };

        const unassignedDirectReports = assignableDirects.filter((m: any) => {
          const empId = String(m.employee_id || '');
          return !isEmpAlreadyAssignedForPeriod(empId) && !getEmpPendingEvaluation(empId);
        });

        if (unassignedDirectReports.length > 0) {
          const daysRemaining = isEarlyNextMonth
            ? (2 - todayDate)
            : (daysInCurrentMonth - todayDate) + 2;
          const isLastDay = isEarlyNextMonth && todayDate === 2;
          return {
            type: 'manager_metrics_setup' as const,
            periodName: targetPeriodName,
            dueDateText: isLastDay
              ? `Final Due Date Today (2nd of Month - ${unassignedDirectReports.length} Unassigned)`
              : `${daysRemaining} Day${daysRemaining > 1 ? 's' : ''} Left (Due 2nd - ${unassignedDirectReports.length} Unassigned)`,
            canCheckOutAnyway: !isLastDay,
            isPreWeekoff: false
          };
        }
      }

      // Helper: check if a date string is an approved leave day for the current employee
      const isApprovedLeaveDay = (dateStr: string): boolean => {
        if (!leaveRequests.length) return false;
        const dateObj = new Date(dateStr);
        // LeaveRequest.employee_id stores company employee_id only; never compare against employees.id (can collide with another person's employee_id).
        const empCodeStr = String(currentEmployee?.employee_id || '');
        if (!empCodeStr) return false;
        return leaveRequests.some((leave: any) => {
          if (leave.status !== 'Approved') return false;
          if (leave.request_type !== 'Leave') return false;
          if (isHalfDayLeave(leave.total_days)) return false;
          const leaveEmpId = String(leave.employee_id || '');
          if (leaveEmpId !== empCodeStr) return false;
          if (!leave.from_date || !leave.to_date) return false;
          const from = new Date(leave.from_date);
          const to = new Date(leave.to_date);
          const isCancelled = leave.cancelled_dates?.includes(dateStr);
          return dateObj >= from && dateObj <= to && !isCancelled;
        });
      };

      const getDailyRecordsForResponse = (r: any, c?: any): any[] => {
        if (r.daily_records && Array.isArray(r.daily_records) && r.daily_records.length > 0) {
          return r.daily_records;
        }
        const startDate = r.startDate || r.start_date || c?.startDate || c?.start_date || '';
        const endDate = r.endDate || r.end_date || c?.endDate || c?.end_date || '';
        if (startDate && endDate) {
          return initializeYearlyDailyRecords(startDate, endDate);
        }
        return [];
      };

      const isDailyResponse = (r: any, c?: any, pName?: string): boolean => {
        const p = (pName || c?.periodName || c?.name || r?.periodName || '').toLowerCase();
        return (
          r?.milestone_frequency === 'daily' ||
          r?.frequency === 'daily' ||
          c?.frequency === 'daily' ||
          Boolean(r?.daily_records && Array.isArray(r.daily_records) && r.daily_records.length > 0) ||
          p.includes('daily')
        );
      };

      const isCompanyHoliday = (dateStr: string): boolean => {
        return holidaysList.some((h: any) => {
          const hDate = h.date ? String(h.date).split('T')[0] : '';
          return hDate === dateStr && (h.is_holiday || h.holiday_name || h.type === 'Holiday' || h.type === 'Company Holiday');
        });
      };

      const isApprovedLeaveOrHoliday = (dateStr: string): boolean => {
        return isApprovedLeaveDay(dateStr) || isCompanyHoliday(dateStr);
      };

      // 2. Employee Phase: Pending self-assessment check
      const userResponses = (responses || []).filter((r) => {
        if (!r) return false;
        const cycle = (cycles || []).find((c) => c.id === r.cycleId);
        const periodName = cycle?.periodName || cycle?.name || r.periodName || "Performance Metrics";

        const isDaily = isDailyResponse(r, cycle, periodName);

        const rStatus = String(r.status || '').toLowerCase().trim();
        const isOverallSubmittedOrApproved =
          rStatus === 'submitted_to_manager' ||
          rStatus === 'manager_review' ||
          rStatus === 'manager_approved' ||
          rStatus === 'approved' ||
          rStatus === 'completed' ||
          rStatus === 'sm_final_approval' ||
          Boolean(r.employeeSubmittedAt);

        const isWeekly = cycle?.frequency === 'weekly' || r?.frequency === 'weekly';
        const isExplicitYearly = !isWeekly && (
          cycle?.frequency === 'yearly' ||
          r?.frequency === 'yearly' ||
          periodName.toLowerCase().includes('annual') ||
          periodName.toLowerCase().includes('yearly') ||
          periodName.toLowerCase().includes('fy 20')
        );

        // A response is yearly milestones if explicitly yearly OR if it has multiple sub-records
        const isYearly = isExplicitYearly ||
          (((r as any).monthly_records && (r as any).monthly_records.length > 1) ||
           ((r as any).weekly_records && (r as any).weekly_records.length > 0) ||
           ((r as any).daily_records && (r as any).daily_records.length > 0)) ||
          isDaily;

        // If the entire evaluation response is already submitted or approved, it cannot be pending
        // UNLESS it's a daily/yearly cycle with individual incomplete milestone dates.
        if (isOverallSubmittedOrApproved && !isDaily && !isExplicitYearly) {
          return false;
        }

        const hasPendingMonth = isYearly && !isDaily && (r as any).monthly_records && (r as any).monthly_records.some((m: any) => {
          if (m.status !== 'pending_employee') return false;
          const monthlyRecords: any[] = (r as any).monthly_records;
          const minMonth = monthlyRecords.length > 0 ? Math.min(...monthlyRecords.map((item: any) => item.monthIndex)) : 1;
          if (m.monthIndex === minMonth) return true;
          const prev = monthlyRecords.find((p: any) => p.monthIndex === m.monthIndex - 1);
          return !prev || prev.status === 'manager_approved' || prev.status === 'submitted_to_manager';
        });

        const hasPendingQuarter = isYearly && !isDaily && (r as any).quarterly_records && (r as any).quarterly_records.some((q: any) => {
          if (q.status !== 'pending_employee') return false;
          const quarterlyRecords: any[] = (r as any).quarterly_records;
          const minQuarter = quarterlyRecords.length > 0 ? Math.min(...quarterlyRecords.map((item: any) => item.quarterIndex)) : 1;
          if (q.quarterIndex === minQuarter) return true;
          const prev = quarterlyRecords.find((p: any) => p.quarterIndex === q.quarterIndex - 1);
          return !prev || prev.status === 'manager_approved' || prev.status === 'submitted_to_manager';
        });

        const hasPendingWeek = isYearly && !isDaily && (r as any).weekly_records && (r as any).weekly_records.some((w: any) => {
          if (w.status !== 'pending_employee') return false;
          const weeklyRecords: any[] = (r as any).weekly_records;
          const minWeek = weeklyRecords.length > 0 ? Math.min(...weeklyRecords.map((item: any) => item.weekIndex)) : 1;
          if (w.weekIndex === minWeek || w.weekIndex === 26) return true;
          const prev = weeklyRecords.find((p: any) => p.weekIndex === w.weekIndex - 1);
          return !prev || prev.status === 'manager_approved' || prev.status === 'submitted_to_manager';
        });

        const hasPendingDay = isDaily && (() => {
          const s = String(r.status || '').toLowerCase().trim();
          const dailyRecords = getDailyRecordsForResponse(r, cycle);
          if (dailyRecords.length > 0) {
            const todayRec = dailyRecords.find((d: any) => d.date === todayStr || d.date === localTodayStr);
            if (todayRec) {
              const recS = String(todayRec.status || '').toLowerCase().trim();
              return recS === 'pending_employee';
            }
            const startDateStr = r.startDate || r.start_date || cycle?.startDate || '';
            const endDateStr = r.endDate || r.end_date || cycle?.endDate || '';
            const isTodayInCycle = (!startDateStr || todayStr >= startDateStr || localTodayStr >= startDateStr) && (!endDateStr || todayStr <= endDateStr || localTodayStr <= endDateStr);
            return isTodayInCycle && dailyRecords.some((d: any) => (d.date <= todayStr || d.date <= localTodayStr) && String(d.status || '').toLowerCase().trim() === 'pending_employee');
          }
          // If no dailyRecords sub-array, check the response-level status
          if (s === 'submitted_to_manager' || s === 'manager_review' || s === 'manager_approved' || s === 'approved' || s === 'completed' || s === 'sm_final_approval') {
            return false;
          }
          return s !== 'submitted_to_manager' && s !== 'manager_review' && s !== 'manager_approved' && s !== 'approved';
        })();

        const isPending = isDaily
          ? hasPendingDay
          : (hasPendingMonth || hasPendingQuarter || hasPendingWeek || r.status === 'employee_in_progress' || r.status === 'returned_to_employee' || r.status === 'Assigned to Employee' || r.status === 'pending_employee' || !r.employeeSubmittedAt);
        if (!isPending) return false;

        const rEmpCode = clean(r.employeeCode);
        const rEmpId = clean(r.employeeId);
        const rDbId = clean((r as any).employee_id);
        const rName = String(r.employeeName || '').trim().toLowerCase().replace(/\s+/g, ' ');

        const isCodeMatch = myEvalEmpIds.some(id => id && (id === rEmpCode || id === rEmpId || id === rDbId));

        return isCodeMatch;
      });

      if (!userResponses || userResponses.length === 0) return null;

      // Helper: find the last working day before a given date (skips weekends + approved leave days)
      const getPrevWorkingDay = (dateStr: string): string => {
        const d = new Date(dateStr);
        d.setDate(d.getDate() - 1);
        let safety = 0;
        while (safety < 7) {
          const dayOfWeek = d.getDay();
          const dStr = d.toISOString().split("T")[0];
          const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
          const isLeave = isApprovedLeaveOrHoliday(dStr);
          if (!isWeekend && !isLeave) return dStr;
          d.setDate(d.getDate() - 1);
          safety++;
        }
        return new Date(new Date(dateStr).getTime() - 86400000).toISOString().split("T")[0];
      };

      for (const resp of userResponses) {
        const cycle = (cycles || []).find((c) => c.id === resp.cycleId);

        const periodName = cycle?.periodName || cycle?.name || "Performance Metrics";
        const dueDateRaw = (cycle as any)?.dueDate || (cycle as any)?.due_date || cycle?.endDate;
        const endDateStr = dueDateRaw ? dueDateRaw.split("T")[0] : todayStr;
        const startDateRaw = cycle?.startDate || (resp as any)?.startDate || (resp as any)?.start_date;
        const startDateStr = startDateRaw ? String(startDateRaw).split("T")[0] : "";

        const endDateObj = new Date(endDateStr);
        const endDay = endDateObj.getDay();

        const isDueToday = endDateStr === todayStr;
        const isWeekendDue = endDay === 6 || endDay === 0;
        const isLeaveDue = !isDueToday && isApprovedLeaveOrHoliday(endDateStr);

        const diffTime = endDateObj.getTime() - new Date(todayStr).getTime();
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

        const isPreWeekoff = todayDay === 5 && isWeekendDue && diffDays >= 0 && diffDays <= 2;
        const prevWorkingDay = (isLeaveDue || isWeekendDue) ? getPrevWorkingDay(endDateStr) : null;
        const isPreLeaveDay = Boolean(prevWorkingDay && todayStr === prevWorkingDay);

        // =========================================================================
        // 1. DAILY MILESTONE CADENCE CHECK (Priority 1)
        // =========================================================================
        const isDaily = isDailyResponse(resp, cycle, periodName);
        if (isDaily) {
          const isTodayWeekend = todayDay === 0 || todayDay === 6;
          const isTodayLeaveOrHoliday = isApprovedLeaveOrHoliday(todayStr);

          // Week-off (Sat/Sun) and Holiday Checkout: If working on a week-off or holiday,
          // never restrict or block checkout with evaluation requirements.
          const isExempt = isTodayWeekend || isTodayLeaveOrHoliday;

          if (!isExempt) {
            const respStatus = String(resp.status || '').toLowerCase().trim();
            const dailyRecords: any[] = getDailyRecordsForResponse(resp, cycle);
            let isTodayPending = false;
            let dayLabel = 'Today';

            if (dailyRecords.length > 0) {
              const todayRec = dailyRecords.find((d: any) => d.date === todayStr || d.date === localTodayStr);
              if (todayRec) {
                const recStatus = String(todayRec.status || '').toLowerCase().trim();
                isTodayPending = recStatus === 'pending_employee';
                dayLabel = todayRec.dayLabel || 'Today';
              } else {
                const isTodayActive = (!startDateStr || todayStr >= startDateStr || localTodayStr >= startDateStr) && (!endDateStr || todayStr <= endDateStr || localTodayStr <= endDateStr);
                if (isTodayActive) {
                  isTodayPending = dailyRecords.some((d: any) => (d.date <= todayStr || d.date <= localTodayStr) && String(d.status || '').toLowerCase().trim() === 'pending_employee');
                }
              }
            } else {
              // If the response as a whole was already submitted to manager or approved, do not block checkout
              if (respStatus === 'submitted_to_manager' || respStatus === 'manager_review' || respStatus === 'manager_approved' || respStatus === 'approved' || respStatus === 'completed' || respStatus === 'sm_final_approval') {
                continue;
              }
              const isTodayActive = (!startDateStr || todayStr >= startDateStr || localTodayStr >= startDateStr) && (!endDateStr || todayStr <= endDateStr || localTodayStr <= endDateStr);
              const isSubmitted = respStatus === 'submitted_to_manager' || respStatus === 'manager_review' || respStatus === 'manager_approved' || respStatus === 'approved' || respStatus === 'completed';
              isTodayPending = isTodayActive && !isSubmitted && (respStatus === 'pending_employee' || respStatus === 'employee_in_progress' || respStatus === 'assigned to employee' || !resp.employeeSubmittedAt);
            }

            if (isTodayPending) {
              return {
                type: 'employee_eval' as const,
                periodName: `${periodName} (${dayLabel})`,
                dueDateText: 'Daily Evaluation Due Today',
                canCheckOutAnyway: false, // Strict block: cannot checkout until today's daily metrics are completed
                isPreWeekoff: isPreWeekoff || isPreLeaveDay,
              };
            }
          }

          // If today is exempt or already submitted/approved, do not fall through to yearly monthly checks
          continue;
        }

        const respStatus = String(resp.status || '').toLowerCase().trim();
        const isOverallSubmittedOrApproved =
          respStatus === 'submitted_to_manager' ||
          respStatus === 'manager_review' ||
          respStatus === 'manager_approved' ||
          respStatus === 'approved' ||
          respStatus === 'completed' ||
          respStatus === 'sm_final_approval' ||
          Boolean(resp.employeeSubmittedAt);

        const isWeekly = cycle?.frequency === 'weekly' || resp?.frequency === 'weekly';
        const isExplicitYearly = !isWeekly && (
          cycle?.frequency === 'yearly' ||
          resp?.frequency === 'yearly' ||
          periodName.toLowerCase().includes('annual') ||
          periodName.toLowerCase().includes('yearly') ||
          periodName.toLowerCase().includes('fy 20')
        );

        // If the evaluation as a whole is already submitted or approved, it is NOT pending
        // unless it's an explicit yearly multi-milestone cycle with an upcoming milestone
        if (isOverallSubmittedOrApproved && !isExplicitYearly) {
          continue;
        }

        const isYearly = isExplicitYearly || (
          !isWeekly && (
            ((resp as any)?.monthly_records && (resp as any).monthly_records.length > 1) ||
            ((resp as any)?.weekly_records && (resp as any).weekly_records.length > 0)
          )
        );
        const isMonthly = !isWeekly && !isYearly;

        const formatDDMMYYYY = (isoStr: string) => {
          try {
            const d = new Date(isoStr + 'T00:00:00');
            const dd = String(d.getDate()).padStart(2, '0');
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            return `${dd}/${mm}/${d.getFullYear()}`;
          } catch { return isoStr; }
        };

        // Count elapsed working days (skipping weekends and approved leave/holiday days) between two dates:
        const countWorkingDaysBetween = (fromExclusiveStr: string, toInclusiveStr: string): number => {
          let count = 0;
          let curr = new Date(fromExclusiveStr + 'T00:00:00');
          curr.setDate(curr.getDate() + 1);
          const target = new Date(toInclusiveStr + 'T00:00:00');
          while (curr <= target) {
            const dayOfWeek = curr.getDay();
            const currStr = curr.toISOString().split('T')[0];
            const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
            const isLeave = isApprovedLeaveOrHoliday(currStr);
            if (!isWeekend && !isLeave) {
              count++;
            }
            curr.setDate(curr.getDate() + 1);
          }
          return count;
        };

        // Get working days elapsed from the 1st of current month up to today (inclusive):
        const getWorkingDaysFromMonthStart = (targetDateStr: string): number => {
          const target = new Date(targetDateStr + 'T00:00:00');
          const startOfMonth = new Date(target.getFullYear(), target.getMonth(), 1);
          let count = 0;
          let curr = new Date(startOfMonth);
          while (curr <= target) {
            const dayOfWeek = curr.getDay();
            const currStr = curr.toISOString().split('T')[0];
            const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
            const isLeave = isApprovedLeaveOrHoliday(currStr);
            if (!isWeekend && !isLeave) {
              count++;
            }
            curr.setDate(curr.getDate() + 1);
          }
          return count;
        };

        if (isYearly) {
          const isWeeklySub = (resp as any).milestone_frequency === 'weekly' || ((resp as any).weekly_records && (resp as any).weekly_records.length > 0 && !(resp as any).monthly_records?.length && !(resp as any).quarterly_records?.length);
          const isQuarterlySub = (resp as any).milestone_frequency === 'quarterly' || ((resp as any).quarterly_records && (resp as any).quarterly_records.length > 0 && !(resp as any).monthly_records?.length && !(resp as any).weekly_records?.length);

          if (isWeeklySub) {
            const weeklyRecords: any[] = (resp as any).weekly_records || [];
            const minWeek = weeklyRecords.length > 0 ? Math.min(...weeklyRecords.map((item: any) => item.weekIndex)) : 1;
            const curWeekRec = weeklyRecords.find((w: any) => {
              if (w.status !== 'pending_employee') return false;
              if (w.weekIndex === minWeek || w.weekIndex === 26) return true;
              const prevRec = weeklyRecords.find((p: any) => p.weekIndex === w.weekIndex - 1);
              return !prevRec || prevRec.status === 'manager_approved' || prevRec.status === 'submitted_to_manager';
            });

            if (curWeekRec && curWeekRec.status === 'pending_employee') {
              const weekLabel = curWeekRec.weekLabel || `Week ${curWeekRec.weekIndex}`;
              const wEndDateStr = curWeekRec.endDate ? String(curWeekRec.endDate).split('T')[0] : endDateStr;

              // If the current week is still ongoing (e.g. Monday-Sunday, 12/10 - 18/10), do not prompt checkout yet!
              if (todayStr <= wEndDateStr) {
                continue;
              }

              // The week has ended (Sunday passed). Working days start counting from Monday:
              // Day 1 (Monday): Prompt with grace period ("Check Out Anyway" allowed)
              // Day 2 (Tuesday): Prompt with grace period ("Check Out Anyway" allowed)
              // Day 3 (Wednesday): MANDATORY ("Final Working Day to Submit / Check Out Anyway" blocked)
              // Day > 3: OVERDUE (Strictly blocked until submitted)
              const elapsedWorkingDays = countWorkingDaysBetween(wEndDateStr, todayStr);
              const isOverdueStrict = elapsedWorkingDays > 3;
              const isLastGraceDay = elapsedWorkingDays === 3; // Wednesday is mandatory
              const workingDaysLeft = Math.max(0, 3 - elapsedWorkingDays);

              return {
                type: 'employee_eval' as const,
                periodName: `${periodName} (${weekLabel})`,
                dueDateText: isOverdueStrict
                  ? `Overdue (${weekLabel} submission mandatory)`
                  : isLastGraceDay
                    ? `Mandatory: Final Day to Submit ${weekLabel} (Wednesday)`
                    : `Due in ${workingDaysLeft} Working Day${workingDaysLeft > 1 ? 's' : ''} (Wednesday)`,
                canCheckOutAnyway: !isOverdueStrict && !isLastGraceDay,
                isPreWeekoff: isPreWeekoff || isPreLeaveDay,
                targetWeek: curWeekRec.weekIndex,
              };
            }
          } else if (isQuarterlySub) {
            const quarterlyRecords: any[] = (resp as any).quarterly_records || [];
            const minQuarter = quarterlyRecords.length > 0 ? Math.min(...quarterlyRecords.map((item: any) => item.quarterIndex)) : 1;
            const curQuarterRec = quarterlyRecords.find((q: any) => {
              if (q.status !== 'pending_employee') return false;
              if (q.quarterIndex === minQuarter) return true;
              const prevRec = quarterlyRecords.find((p: any) => p.quarterIndex === q.quarterIndex - 1);
              return !prevRec || prevRec.status === 'manager_approved' || prevRec.status === 'submitted_to_manager';
            });

            if (curQuarterRec && curQuarterRec.status === 'pending_employee') {
              const qLabel = curQuarterRec.quarterLabel || curQuarterRec.quarterName || `Q${curQuarterRec.quarterIndex}`;
              let qEndStr = curQuarterRec.endDate ? String(curQuarterRec.endDate).split('T')[0] : '';
              if (!qEndStr) {
                const baseYear = cycle?.startDate ? new Date(cycle.startDate).getFullYear() : currentYear;
                if (curQuarterRec.quarterIndex === 1) qEndStr = `${baseYear}-06-30`;
                else if (curQuarterRec.quarterIndex === 2) qEndStr = `${baseYear}-09-30`;
                else if (curQuarterRec.quarterIndex === 3) qEndStr = `${baseYear}-12-31`;
                else if (curQuarterRec.quarterIndex === 4) qEndStr = `${baseYear + 1}-03-31`;
                else qEndStr = endDateStr;
              }

              const isQuarterStillInProgress = todayStr <= qEndStr;
              if (isQuarterStillInProgress) {
                // Quarter is still ongoing (e.g. today is 30-Sep) - do not interrupt checkout
                continue;
              } else {
                const workingDaysElapsed = countWorkingDaysBetween(qEndStr, todayStr);
                const isWithin5WorkingDays = workingDaysElapsed <= 5;
                const isLastWorkingDayOfWindow = workingDaysElapsed === 5;
                const isOverdueWorkingDays = workingDaysElapsed > 5;
                const workingDaysLeft = Math.max(0, 5 - workingDaysElapsed);

                if (isWithin5WorkingDays || isOverdueWorkingDays) {
                  return {
                    type: 'employee_eval' as const,
                    periodName: `${periodName} (${qLabel} Progress)`,
                    dueDateText: isLastWorkingDayOfWindow
                      ? 'Final Due Date Today (5th Working Day)'
                      : isOverdueWorkingDays
                        ? 'Overdue (Due on 5th Working Day)'
                        : `Due on 5th Working Day (${workingDaysLeft} Working Day${workingDaysLeft > 1 ? 's' : ''} Left)`,
                    canCheckOutAnyway: !isLastWorkingDayOfWindow && !isOverdueWorkingDays,
                    isPreWeekoff: isPreWeekoff || isPreLeaveDay,
                  };
                }
              }
            }
          } else {
            // Yearly Evaluation: Check the active actionable unlocked monthly milestone starting from first available month onwards
            const monthlyRecords: any[] = (resp as any).monthly_records || [];
            const minMonth = monthlyRecords.length > 0 ? Math.min(...monthlyRecords.map((item: any) => item.monthIndex)) : 1;
            const curMonthRec = monthlyRecords.find((m: any) => {
              if (m.status !== 'pending_employee') return false;
              if (m.monthIndex === minMonth) return true;
              const prevRec = monthlyRecords.find((p: any) => p.monthIndex === m.monthIndex - 1);
              return !prevRec || prevRec.status === 'manager_approved' || prevRec.status === 'submitted_to_manager';
            });
            const monthTitle = curMonthRec ? curMonthRec.monthName : 'Monthly Progress';

            if (curMonthRec && curMonthRec.status === 'pending_employee') {
              let mEndStr = curMonthRec.endDate ? String(curMonthRec.endDate).split('T')[0] : '';
              if (!mEndStr) {
                const baseYear = cycle?.startDate ? new Date(cycle.startDate).getFullYear() : (curMonthRec.calendarYear || currentYear);
                const calMonth = curMonthRec.calendarMonth || (curMonthRec.monthIndex <= 9 ? curMonthRec.monthIndex + 3 : curMonthRec.monthIndex - 9);
                const calYear = curMonthRec.calendarYear || (calMonth >= 4 ? baseYear : baseYear + 1);
                const lastDay = new Date(calYear, calMonth, 0).getDate();
                mEndStr = `${calYear}-${String(calMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
              }

              const isMonthStillInProgress = todayStr <= mEndStr;

              if (isMonthStillInProgress) {
                // Month is still ongoing (e.g. today is 30-Sep) - do not interrupt checkout
                continue;
              } else {
                // Post-month window: Count working days from start of the submission month (day after month end)
                const workingDaysElapsed = countWorkingDaysBetween(mEndStr, todayStr);
                const isWithin5WorkingDays = workingDaysElapsed <= 5;
                const isLastWorkingDayOfWindow = workingDaysElapsed === 5;
                const isOverdueWorkingDays = workingDaysElapsed > 5;
                const workingDaysLeft = Math.max(0, 5 - workingDaysElapsed);

                if (isWithin5WorkingDays || isOverdueWorkingDays) {
                  return {
                    type: 'employee_eval' as const,
                    periodName: `${periodName} (${monthTitle} Progress)`,
                    dueDateText: isLastWorkingDayOfWindow
                      ? 'Final Due Date Today (5th Working Day)'
                      : isOverdueWorkingDays
                        ? 'Overdue (Due on 5th Working Day)'
                        : `Due on 5th Working Day (${workingDaysLeft} Working Day${workingDaysLeft > 1 ? 's' : ''} Left)`,
                    canCheckOutAnyway: !isLastWorkingDayOfWindow && !isOverdueWorkingDays,
                    isPreWeekoff: isPreWeekoff || isPreLeaveDay,
                  };
                }
              }
            }
          }
        } else if (isMonthly) {
          // Monthly self-assessment window: 1st to 5th WORKING DAY of the FOLLOWING month
          const isMonthStillInProgress = todayStr <= endDateStr;

          if (isMonthStillInProgress) {
            // Month is still ongoing (e.g. today is 30-Sep) - do not interrupt checkout
            continue;
          } else {
            // Post-month evaluation submission window
            const workingDaysElapsed = countWorkingDaysBetween(endDateStr, todayStr);
            const isWithin5WorkingDays = workingDaysElapsed <= 5;
            const isLastWorkingDayOfWindow = workingDaysElapsed === 5;
            const isOverdueWorkingDays = workingDaysElapsed > 5;
            const workingDaysLeft = Math.max(0, 5 - workingDaysElapsed);

            if (isWithin5WorkingDays || isOverdueWorkingDays) {
              return {
                type: 'employee_eval' as const,
                periodName,
                dueDateText: isLastWorkingDayOfWindow
                  ? 'Final Due Date Today (5th Working Day)'
                  : isOverdueWorkingDays
                    ? 'Overdue (Due on 5th Working Day)'
                    : `Due on 5th Working Day (${workingDaysLeft} Working Day${workingDaysLeft > 1 ? 's' : ''} Left)`,
                canCheckOutAnyway: !isLastWorkingDayOfWindow && !isOverdueWorkingDays,
                isPreWeekoff: isPreWeekoff || isPreLeaveDay,
              };
            }
          }
        } else {
          // Quarterly / Weekly / Other cycles
          const isQuarterlyCycle = cycle?.frequency === 'quarterly' || resp.frequency === 'quarterly' || periodName.toLowerCase().includes('q1') || periodName.toLowerCase().includes('q2') || periodName.toLowerCase().includes('q3') || periodName.toLowerCase().includes('q4');
          
          if (isQuarterlyCycle) {
            const isQuarterStillInProgress = todayStr <= endDateStr;
            if (isQuarterStillInProgress) {
              // Quarter is still ongoing (e.g. today is 30-Sep) - do not interrupt checkout
              continue;
            } else {
              const workingDaysElapsed = countWorkingDaysBetween(endDateStr, todayStr);
              const isWithin5WorkingDays = workingDaysElapsed <= 5;
              const isLastWorkingDayOfWindow = workingDaysElapsed === 5;
              const isOverdueWorkingDays = workingDaysElapsed > 5;
              const workingDaysLeft = Math.max(0, 5 - workingDaysElapsed);

              if (isWithin5WorkingDays || isOverdueWorkingDays) {
                return {
                  type: 'employee_eval' as const,
                  periodName,
                  dueDateText: isLastWorkingDayOfWindow
                    ? 'Final Due Date Today (5th Working Day)'
                    : isOverdueWorkingDays
                      ? 'Overdue (Due on 5th Working Day)'
                      : `Due on 5th Working Day (${workingDaysLeft} Working Day${workingDaysLeft > 1 ? 's' : ''} Left)`,
                  canCheckOutAnyway: !isLastWorkingDayOfWindow && !isOverdueWorkingDays,
                  isPreWeekoff: isPreWeekoff || isPreLeaveDay,
                };
              }
            }
          }

          if (isWeekly) {
            // Determine the specific week's end date (e.g. Sunday 25/10/2026) rather than full multi-month cycle endDate
            let weeklyEndDateStr = resp?.endDate ? String(resp.endDate).split("T")[0] : endDateStr;
            const curWeeklyRecords = (resp as any)?.weekly_records || [];
            if (curWeeklyRecords.length > 0) {
              const activeWeekRec = curWeeklyRecords.find((w: any) => Boolean(w.startDate && w.endDate && todayStr >= w.startDate && todayStr <= w.endDate)) || curWeeklyRecords[0];
              if (activeWeekRec?.endDate) {
                weeklyEndDateStr = String(activeWeekRec.endDate).split("T")[0];
              }
            } else {
              // Parse from periodName or form e.g. "Weekly (19/10/2026 - 25/10/2026)"
              const pName = String(resp?.periodName || (resp as any)?.form || periodName || '').trim();
              const match = pName.match(/(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2})\/(\d{2})\/(\d{4})/);
              if (match) {
                weeklyEndDateStr = `${match[6]}-${match[5]}-${match[4]}`;
              }
            }

            const isWeekStillInProgress = todayStr <= weeklyEndDateStr;
            if (isWeekStillInProgress) {
              // Current week is still ongoing (Mon-Sun) - do not interrupt checkout
              continue;
            } else {
              const elapsedWorkingDays = countWorkingDaysBetween(weeklyEndDateStr, todayStr);
              const isOverdueStrict = elapsedWorkingDays > 3;
              const isLastGraceDay = elapsedWorkingDays === 3; // Wednesday is mandatory
              const workingDaysLeft = Math.max(0, 3 - elapsedWorkingDays);

              return {
                type: 'employee_eval' as const,
                periodName,
                dueDateText: isOverdueStrict
                  ? `Overdue (${periodName} submission mandatory)`
                  : isLastGraceDay
                    ? `Mandatory: Final Day to Submit ${periodName} (Wednesday)`
                    : `Due in ${workingDaysLeft} Working Day${workingDaysLeft > 1 ? 's' : ''} (Wednesday)`,
                canCheckOutAnyway: !isOverdueStrict && !isLastGraceDay,
                isPreWeekoff: isPreWeekoff || isPreLeaveDay,
              };
            }
          }

          const isWithinPromptWindow = (diffDays >= 0 && diffDays <= 2);

          if (isDueToday || diffDays <= 0 || isPreWeekoff || isPreLeaveDay || isWithinPromptWindow) {
            const isStrictBlocked = isDueToday || diffDays <= 0;
            return {
              type: 'employee_eval' as const,
              periodName,
              dueDateText: isDueToday
                ? 'Due Today'
                : diffDays < 0
                  ? `Overdue (${formatDDMMYYYY(endDateStr)})`
                  : `Due ${formatDDMMYYYY(endDateStr)} (${diffDays} Day${diffDays > 1 ? 's' : ''} Left)`,
              canCheckOutAnyway: !isStrictBlocked,
              isPreWeekoff: isPreWeekoff || isPreLeaveDay,
            };
          }
        }
      }
    } catch (err) {
      console.error("Error checking pending evaluation before checkout:", err);
    }

    return null;
  };

  const handleCheckOutAction = async () => {
    setIsActionLoading(true);
    const pendingEval = await checkPendingEvaluationBeforeCheckout();
    setIsActionLoading(false);

    if (pendingEval) {
      setPendingEvalPrompt({
        isOpen: true,
        type: pendingEval.type,
        periodName: pendingEval.periodName,
        dueDateText: pendingEval.dueDateText,
        isPreWeekoff: pendingEval.isPreWeekoff,
        canCheckOutAnyway: pendingEval.canCheckOutAnyway,
        targetWeek: (pendingEval as any).targetWeek,
      });
    } else {
      setConfirmModal(true);
    }
  };

  const handleCheckOut = async () => {
    setIsActionLoading(true);
    try {
      if (isLunchBreak) {
        toast.error("Lunch Break Active. Please stop lunch break before checkout.");
        return;
      }
      if (isTeaBreak) {
        toast.error("Tea Break Active. Please stop tea break before checkout.");
        return;
      }
      const userId = localStorage.getItem("user_id");
      if (!userId) {
        toast.error("User ID not found.");
        return;
      }
      const clientIp = await getClientPublicIp();
      const response = await fetchWithTimeout(`${BASE_URL}/attendance/checkout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localStorage.getItem("token")}`,
        },
        body: JSON.stringify({ user_id: Number(userId), client_ip: clientIp }),
      }, 15_000);
      const data = await response.json();
      if (!response.ok) {
        toast.error(data.error || "Checkout Failed");
        return;
      }
      const attendanceResponse = await fetchWithTimeout(
        `${BASE_URL}/attendance/history/${userId}`,
        {},
        15_000,
      );
      const attendanceHistory = await attendanceResponse.json();
      setAttendanceData(attendanceHistory);
      const todayDate = getTodayKey();
      const totalWorkedSeconds = checkInTime
        ? Math.max(
          Math.floor((new Date().getTime() - checkInTime.getTime()) / 1000) -
          totalLunchSeconds -
          totalTeaSeconds,
          0,
        )
        : 0;
      const formattedTimer = formatSeconds(totalWorkedSeconds);
      const summary = {
        date: todayDate,
        timer: formattedTimer,
        totalLunchSeconds,
        totalTeaSeconds,
      };
      saveTodayAttendanceSummary(userId, summary);
      setTodayAttendanceSummary(summary);
      setIsCheckedIn(false);
      setHasCheckedOutToday(true);
      setCheckInTime(null);
      setTimer(formattedTimer);
      setIsPaused(false);
      setPausedStartTime(null);
      setTotalPausedSeconds(0);
      setPausedTimer("");
      localStorage.removeItem(`checkInTime_${userId}`);
      localStorage.removeItem(`isPaused_${userId}`);
      localStorage.removeItem(`pausedStartTime_${userId}`);
      localStorage.removeItem(`totalPausedSeconds_${userId}`);
      toast.success("You have checked out successfully.");
      window.dispatchEvent(new Event('refreshTeamStatus'));
    } catch (error) {
      toast.error("Something went wrong while checking out.");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleLunchBreak = async () => {
    if (!isCheckedIn) {
      toast.error("Check-In Required. Please check in before starting Lunch Break.");
      return;
    }
    setIsActionLoading(true);
    try {
      const userId = localStorage.getItem("user_id");
      if (!userId) return;
      const clientIp = await getClientPublicIp();
      if (!isLunchBreak) {
        const response = await fetch(`${BASE_URL}/attendance/lunch-break`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("token")}`,
          },
          body: JSON.stringify({ user_id: Number(userId), action: "start", client_ip: clientIp }),
        });
        const data = await response.json();
        if (!response.ok || !data.success) {
          toast.error(data.error || "Failed to start lunch break");
          return;
        }
        setLunchStartTime(new Date());
        setIsLunchBreak(true);
        window.dispatchEvent(new Event('refreshTeamStatus'));
      } else {
        if (lunchStartTime) {
          const seconds = Math.max(
            0,
            Math.floor(
              (new Date().getTime() - lunchStartTime.getTime()) / 1000,
            ),
          );
          setTotalLunchSeconds((prev) => prev + seconds);
          setIsLunchBreak(false);
          setLunchStartTime(null);
          await fetch(`${BASE_URL}/attendance/lunch-break`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${localStorage.getItem("token")}`,
            },
            body: JSON.stringify({
              user_id: Number(userId),
              action: "stop",
              break_seconds: seconds,
              client_ip: clientIp,
            }),
          });
          window.dispatchEvent(new Event('refreshTeamStatus'));
        }
      }
    } catch (error) {
      toast.error("Something went wrong.");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handleTeaBreak = async () => {
    const currentUserId = localStorage.getItem("user_id");
    if (!currentUserId) return;

    if (!isTeaBreak && !isCheckedIn) {
      toast.error("Check-In Required. Please check in before starting Tea Break.");
      return;
    }

    setIsActionLoading(true);
    try {
      const clientIp = await getClientPublicIp();
      if (isTeaBreak) {
        const response = await fetch(`${API_URL}/api/attendance/tea-break`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("token")}`,
          },
          body: JSON.stringify({ user_id: Number(currentUserId), action: "stop", client_ip: clientIp }),
        });
        const data = await response.json();
        if (!data.success) {
          toast.error(data.error || "Failed to stop tea break");
          return;
        }
        if (teaStartTime) {
          const seconds = Math.max(
            0,
            Math.floor((new Date().getTime() - teaStartTime.getTime()) / 1000)
          );
          setTotalTeaSeconds((prev) => prev + seconds);
        }
        setIsTeaBreak(false);
        setTeaStartTime(null);
        setTeaTimer("");
        window.dispatchEvent(new Event('refreshTeamStatus'));
      } else {
        const response = await fetch(`${API_URL}/api/attendance/tea-break`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("token")}`,
          },
          body: JSON.stringify({ user_id: Number(currentUserId), action: "start", client_ip: clientIp }),
        });
        const data = await response.json();
        if (!data.success) {
          toast.error(data.error || "Failed to start tea break");
          return;
        }
        setTeaStartTime(new Date());
        setIsTeaBreak(true);
        window.dispatchEvent(new Event('refreshTeamStatus'));
      }
    } catch (error) {
      toast.error("Something went wrong while handling Tea Break.");
    } finally {
      setIsActionLoading(false);
    }
  };

  const handlePauseToggle = async () => {
    if (!isCheckedIn) {
      toast.error("Check-In Required. Please check in before pausing.");
      return;
    }
    if (isLunchBreak || isTeaBreak) {
      toast.error("Active Break. Please stop your break before pausing.");
      return;
    }
    const currentUserId = localStorage.getItem("user_id");
    if (!currentUserId) return;

    setIsActionLoading(true);
    try {
      const action = isPaused ? "stop" : "start";
      const clientIp = await getClientPublicIp();
      const response = await fetch(`${BASE_URL}/attendance/pause`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localStorage.getItem("token")}`,
        },
        body: JSON.stringify({ user_id: Number(currentUserId), action, client_ip: clientIp }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        toast.error(data.error || `Failed to ${action} pause`);
        return;
      }

      if (action === "start") {
        setPausedStartTime(new Date());
        setIsPaused(true);
        localStorage.setItem(`isPaused_${currentUserId}`, "true");
        localStorage.setItem(`pausedStartTime_${currentUserId}`, new Date().toISOString());
        toast.success("Timesheet paused successfully.");
      } else {
        if (pausedStartTime) {
          const seconds = Math.max(
            0,
            Math.floor((new Date().getTime() - pausedStartTime.getTime()) / 1000)
          );
          setTotalPausedSeconds((prev) => prev + seconds);
        }
        setIsPaused(false);
        setPausedStartTime(null);
        setPausedTimer("");
        localStorage.setItem(`isPaused_${currentUserId}`, "false");
        localStorage.removeItem(`pausedStartTime_${currentUserId}`);
        toast.success("Timesheet resumed successfully.");
      }
      window.dispatchEvent(new Event('refreshTeamStatus'));
    } catch (error) {
      toast.error("Something went wrong while toggling timesheet pause.");
    } finally {
      setIsActionLoading(false);
    }
  };

  // --- Leave Handlers ---
  const handleLeaveSubmit = async (
    e: React.FormEvent,
    leaveForm: any,
    editingLeave: any,
  ) => {

    e.preventDefault();
    setIsActionLoading(true);

    try {

      let response;

      const payload = {
        employee_id: currentEmployee?.employee_id,
        employee_name: `${currentEmployee?.first_name} ${currentEmployee?.last_name}`,

        request_type: leaveForm.requestType,

        leave_type: leaveForm.leaveType,

        from_date: leaveForm.fromDate,
        to_date: leaveForm.toDate,

        permission_date: leaveForm.permissionDate,
        from_time: leaveForm.fromTime,
        to_time: leaveForm.toTime,

        total_days: leaveForm.totalDays,

        reporting_manager: currentEmployee?.reporting_manager,

        handover_to: leaveForm.handoverTo,

        reason: leaveForm.reason + (leaveForm.leaveDuration && leaveForm.leaveDuration !== "Full Day" ? ` (${leaveForm.leaveDuration})` : ""),
      };

      if (editingLeave) {

        response = await fetch(
          `${BASE_URL}/leaves/update/${editingLeave.id}`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
          }
        );

      } else {

        response = await fetch(
          `${BASE_URL}/leaves/`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
          }
        );

      }

      const data = await response.json();

      if (data.success) {

        toast.success(
          editingLeave
            ? "Request Updated Successfully"
            : `${leaveForm.requestType} Applied Successfully`
        );

        loadLeaves();

      } else {

        toast.error(data.error || data.message || "Operation Failed");

      }

    } catch (error) {

      console.error(error);

      toast.error("Server Error");

    } finally {
      setIsActionLoading(false);
    }

  };

  const approveLeave = async (id: number) => {
    setIsActionLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/leaves/approve/${id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${localStorage.getItem("token")}`
        }
      });
      const data = await res.json();
      if (data.success) {
        toast.success("Leave Approved");
        loadLeaves();
      }
    } catch (err) {
    } finally {
      setIsActionLoading(false);
    }
  };

  const rejectLeave = async (id: number) => {
    setIsActionLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/leaves/reject/${id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${localStorage.getItem("token")}`
        }
      });
      const data = await res.json();
      if (data.success) {
        toast.success("Leave Rejected");
        loadLeaves();
      }
    } catch (err) {
    } finally {
      setIsActionLoading(false);
    }
  };

  const cancelLeave = async (id: number) => {
    setIsActionLoading(true);
    try {
      const res = await fetch(`${BASE_URL}/leaves/${id}/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          employee_id: currentEmployee?.employee_id
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        toast.success("Your leave has been cancelled successfully.");
        loadLeaves();
      } else {
        toast.error(data.message || "Failed to cancel leave");
      }
    } catch (err) {
      toast.error("Error cancelling leave");
    } finally {
      setIsActionLoading(false);
    }
  };

  // --- Shift Handlers ---
  const submitShiftRequest = async (shiftForm: any) => {
    setIsActionLoading(true);
    try {
      if (!currentEmployee) {
        toast.error("Employee details not found");
        return;
      }

      const hasFile = shiftForm.supportive_document instanceof File;

      let response: Response;
      if (hasFile) {
        const fd = new FormData();
        fd.append("employee_id", String(shiftForm.employee_id));
        fd.append("employee_name", shiftForm.employee_name);
        fd.append("current_shift", shiftForm.current_shift || "");
        fd.append("requested_shift", shiftForm.requested_shift || "");
        fd.append("current_work_mode", shiftForm.current_work_mode || "");
        fd.append("requested_work_mode", shiftForm.requested_work_mode || "");
        fd.append("request_type", shiftForm.request_type || "Shift");
        fd.append("from_date", shiftForm.from_date);
        fd.append("to_date", shiftForm.to_date);
        fd.append("reporting_manager", shiftForm.reporting_manager || "");
        fd.append("reason", shiftForm.reason || "");
        fd.append("supportive_document", shiftForm.supportive_document);

        response = await fetch(`${BASE_URL}/shifts/`, {
          method: "POST",
          body: fd,
        });
      } else {
        response = await fetch(`${BASE_URL}/shifts/`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            employee_id: shiftForm.employee_id,
            employee_name: shiftForm.employee_name,
            current_shift: shiftForm.current_shift,
            requested_shift: shiftForm.requested_shift,
            current_work_mode: shiftForm.current_work_mode,
            requested_work_mode: shiftForm.requested_work_mode,
            request_type: shiftForm.request_type,
            from_date: shiftForm.from_date,
            to_date: shiftForm.to_date,
            reporting_manager: shiftForm.reporting_manager,
            reason: shiftForm.reason,
          }),
        });
      }

      const data = await response.json();

      if (!response.ok) {
        toast.error(data.message);
        return;
      }

      toast.success("Shift Request Submitted Successfully");

      loadShiftRequests();
      loadManagerShiftRequests();

    } catch (err) {
      console.error(err);
      toast.error("Server Error");
    } finally {
      setIsActionLoading(false);
    }
  };

  const approveShift = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/shifts/approve/${id}`, {
        method: "PUT",
      });
      const data = await response.json();
      if (data.success) {
        toast.success("Shift Approved Successfully");
        loadShiftRequests();
        loadManagerShiftRequests();
      }
    } catch (err) {
    } finally {
      setIsActionLoading(false);
    }
  };

  const rejectShift = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/shifts/reject/${id}`, {
        method: "PUT",
      });
      const data = await response.json();
      if (data.success) {
        toast.success("Shift Rejected");
        loadShiftRequests();
        loadManagerShiftRequests();
      }
    } catch (err) {
    } finally {
      setIsActionLoading(false);
    }
  };

  const cancelShiftRequest = async (id: number) => {
    setIsActionLoading(true);
    try {
      const response = await fetch(`${BASE_URL}/shifts/cancel/${id}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${localStorage.getItem("token")}`
        }
      });
      const data = await response.json();
      if (response.ok && data.success) {
        toast.success("Shift Request Cancelled Successfully");
        loadShiftRequests();
        loadManagerShiftRequests();
      } else {
        toast.error(data.message || data.error || "Failed to cancel request");
      }
    } catch (err) {
      console.error(err);
      toast.error("Server Error");
    } finally {
      setIsActionLoading(false);
    }
  };

  const sendBirthdayWish = async (emp: any, customMessage: string) => {
    const senderId = localStorage.getItem("employee_id");
    if (!senderId) {
      toast.error("Sender employee details not found.");
      return;
    }
    try {
      const res = await fetch(`${BASE_URL}/birthday-wishes/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sender_id: Number(senderId),
          receiver_id: emp.employee_id,
          message: customMessage,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Failed to send wishes.");
        return;
      }
      toast.success("Birthday wishes sent successfully!");
      fetchTodayBirthdays();
    } catch (e) {
      console.error(e);
      toast.error("Failed to send wishes.");
    }
  };

  const sendAnniversaryWish = async (emp: any, customMessage: string) => {
    const senderId = localStorage.getItem("employee_id");
    if (!senderId) {
      toast.error("Sender employee details not found.");
      return;
    }
    try {
      const res = await fetch(`${BASE_URL}/work-anniversary/wish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sender_id: Number(senderId),
          receiver_id: emp.employee_id,
          message: customMessage,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Failed to send wishes.");
        return;
      }
      toast.success("Work anniversary wishes sent successfully!");
      fetchTodayAnniversaries();
    } catch (e) {
      console.error(e);
      toast.error("Failed to send wishes.");
    }
  };

  // --- Auto Check-In Reminder (Every 5 mins) ---
  useEffect(() => {
    if (isCheckedIn || hasCheckedOutToday || !currentEmployee) return;

    // Determine if on leave today
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const isOnLeaveToday = leaveRequests.some((leave: any) => {
      const leaveEmpId = String(leave.employee_id || "");
      if (leaveEmpId !== String(currentEmployee.employee_id)) return false;
      if (leave.status !== "Approved") return false;
if (leave.request_type !== "Leave") return false;

// Half-day leave should not stop reminders/check-in
if (isHalfDayLeave(leave.total_days)) return false;
      const fromDate = new Date(leave.from_date);
      const toDate = new Date(leave.to_date);
      fromDate.setHours(0, 0, 0, 0);
      toDate.setHours(0, 0, 0, 0);
      return today >= fromDate && today <= toDate;
    });

    if (isOnLeaveToday) return;

    const intervalId = setInterval(() => {
      toast("🔔 Reminder: Don't forget to check in for today's attendance!", {
        duration: 8000,
        icon: '⏰',
      });
    }, 5 * 60 * 1000); // 5 minutes

    return () => clearInterval(intervalId);
  }, [isCheckedIn, hasCheckedOutToday, currentEmployee, leaveRequests]);



  const loadAllDashboardData = async () => {
    const hasCache = employees.length > 0;
    if (hasCache) {
      setIsRefreshing(true);
    } else {
      setIsPageLoading(true);
    }
    const userId = localStorage.getItem("user_id");

    // Critical requests: the page renders as soon as these finish.
    // Everything else fills in afterwards, so one slow call can't hold the
    // whole dashboard behind the spinner.
    const criticalPromises: Promise<unknown>[] = [];
    const backgroundPromises: Promise<unknown>[] = [
      fetchTodayBirthdays(),
      fetchTodayAnniversaries(),
      loadLeaves(),
    ];

    // Employees list (served from the backend Redis cache) -> then shift data
    // that needs the logged-in employee's code/name.
    const employeesPromise = getEmployees(true).then((empData) => {
      setEmployees(empData);
      return Array.isArray(empData)
        ? empData.find((emp: any) => Number(emp.user_id) === Number(user?.id))
        : null;
    });
    criticalPromises.push(employeesPromise);

    backgroundPromises.push(
      employeesPromise.then((loggedEmp) => {
        if (!loggedEmp) return;
        const managerName = `${loggedEmp.first_name} ${loggedEmp.last_name}`.trim();
        return Promise.allSettled([
          fetchWithTimeout(`${BASE_URL}/shifts/employee/${loggedEmp.employee_id}`)
            .then((res) => res.json())
            .then((data) => setShiftRequests(Array.isArray(data) ? data : [])),
          fetchWithTimeout(`${BASE_URL}/shifts/approvals/${encodeURIComponent(managerName)}`)
            .then((res) => (res.ok ? res.json() : []))
            .then((data) => setManagerShiftRequests(Array.isArray(data) ? data : [])),
        ]);
      })
    );

    if (userId) {
      criticalPromises.push(
          fetchWithTimeout(`${BASE_URL}/attendance/status/${userId}`)
            .then((res) => res.json())
            .then((data) => {
              if (data.checked_in) {
                const checkIn = parseTimeString(data.check_in);
                const lunchSecs = (data.lunch_minutes || 0) * 60;
                const teaSecs = (data.tea_minutes || 0) * 60;
                setIsCheckedIn(true);
                setCheckInTime(checkIn);
                setIsLunchBreak(data.lunch_break || false);
                setIsTeaBreak(data.tea_break || false);
                if (data.lunch_break && data.lunch_start) {
                  setLunchStartTime(parseTimeString(data.lunch_start));
                } else {
                  setLunchStartTime(null);
                }

                if (data.tea_break && data.tea_start) {
                  setTeaStartTime(parseTimeString(data.tea_start));
                } else {
                  setTeaStartTime(null);
                }
                setTotalLunchSeconds(lunchSecs);
                setTotalTeaSeconds(teaSecs);
                
                const pauseSecs = (data.paused_minutes || 0) * 60;
                setIsPaused(data.is_paused || false);
                if (data.is_paused && data.paused_start) {
                  setPausedStartTime(parseTimeString(data.paused_start));
                } else {
                  setPausedStartTime(null);
                }
                setTotalPausedSeconds(pauseSecs);

                const elapsedSeconds = Math.floor((new Date().getTime() - checkIn.getTime()) / 1000);
                const workingSeconds = Math.max(elapsedSeconds - lunchSecs - teaSecs - pauseSecs, 0);
                const hrs = Math.floor(workingSeconds / 3600);
                const mins = Math.floor((workingSeconds % 3600) / 60);
                const secs = workingSeconds % 60;
                setTimer(`${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`);
                clearTodayAttendanceSummary(userId);
              } else if (data.checked_out) {
                setIsCheckedIn(false);
                setHasCheckedOutToday(true);
                setTotalLunchSeconds((data.lunch_minutes || 0) * 60);
                setTotalTeaSeconds((data.tea_minutes || 0) * 60);
                const totalSeconds = Math.floor((data.working_hours || 0) * 3600);
                setTimer(formatSeconds(totalSeconds));
              } else {
                setIsCheckedIn(false);
                const summary = loadTodayAttendanceSummary(userId);
                if (summary) {
                  setTodayAttendanceSummary(summary);
                  setHasCheckedOutToday(true);
                  setTimer(summary.timer);
                  setTotalLunchSeconds(summary.totalLunchSeconds);
                  setTotalTeaSeconds(summary.totalTeaSeconds);
                }
              }
            })
        );

      backgroundPromises.push(
          fetchWithTimeout(`${BASE_URL}/attendance/history/${userId}`)
            .then((res) => res.json())
            .then((data) => {
              setAttendanceData(data);
              const today = getTodayKey();
              const todayRecord = data.find(
                (record: any) => record.date === today
              );
              if (
                todayRecord &&
                todayRecord.checkOut !== "-"
              ) {
                const totalSeconds = Math.floor(
                  Number(todayRecord.workingHours || 0) * 3600
                );
                setHasCheckedOutToday(true);
                setTimer(formatSeconds(totalSeconds));
                setTotalLunchSeconds(
                  (todayRecord.lunchMinutes || 0) * 60
                );
                setTotalTeaSeconds(
                  (todayRecord.teaMinutes || 0) * 60
                );
              }
            })
        );
    }

    const critical = await Promise.allSettled(criticalPromises);
    setIsPageLoading(false);

    const background = await Promise.allSettled(backgroundPromises);
    setIsRefreshing(false);
    [...critical, ...background].forEach((r) => {
      if (r.status === "rejected") {
        console.error("Failed to load dashboard data:", r.reason);
      }
    });
  };

  useEffect(() => {
    loadAllDashboardData();

    const userId = localStorage.getItem("user_id");
    if (userId) {
      const savedCheckInDate = localStorage.getItem(`checkInDate_${userId}`);
      const savedCheckIn = localStorage.getItem(`checkInTime_${userId}`);
      const todayKey = new Date().toISOString().split("T")[0];
      if (savedCheckIn && savedCheckInDate === todayKey) {
        setIsCheckedIn(true);
        setCheckInTime(new Date(savedCheckIn));
      } else {
        localStorage.removeItem(`checkInTime_${userId}`);
        localStorage.removeItem(`checkInDate_${userId}`);
      }
    }
  }, []);

  useEffect(() => {
    socket.on("attendance_update", (payload: any) => {
      if (Number(payload.user_id) === Number(user?.id)) {
        const todayKey = getTodayKey();
        const payloadDate = payload.date || todayKey;
        if (payloadDate !== todayKey) {
          const userId = localStorage.getItem("user_id");
          if (userId) {
            fetch(`${BASE_URL}/attendance/history/${userId}`)
              .then((res) => res.json())
              .then((data) => setAttendanceData(data));
          }
          return;
        }

        if ('checked_in' in payload) setIsCheckedIn(payload.checked_in);
        if ('lunch_break' in payload) setIsLunchBreak(payload.lunch_break);
        if ('tea_break' in payload) setIsTeaBreak(payload.tea_break);
        
        if ('check_in' in payload) {
          if (payload.check_in) {
            setCheckInTime(parseTimeString(payload.check_in));
          } else {
            setCheckInTime(null);
          }
        }

        if ('lunch_start' in payload) {
          if (payload.lunch_break && payload.lunch_start) {
            setLunchStartTime(parseTimeString(payload.lunch_start));
          } else {
            setLunchStartTime(null);
          }
        }

        if ('tea_start' in payload) {
          if (payload.tea_break && payload.tea_start) {
            setTeaStartTime(parseTimeString(payload.tea_start));
          } else {
            setTeaStartTime(null);
          }
        }
        
        if ('lunch_minutes' in payload) setTotalLunchSeconds((payload.lunch_minutes || 0) * 60);
        if ('tea_minutes' in payload) setTotalTeaSeconds((payload.tea_minutes || 0) * 60);
        
        if ('is_paused' in payload) setIsPaused(payload.is_paused || false);
        if ('paused_start' in payload) {
          if (payload.paused_start) {
            setPausedStartTime(parseTimeString(payload.paused_start));
          } else {
            setPausedStartTime(null);
          }
        }
        if ('paused_minutes' in payload) setTotalPausedSeconds((payload.paused_minutes || 0) * 60);

        const userId = localStorage.getItem("user_id");
        if (userId) {
          if (!payload.checked_in && payload.check_out) {
            const summary = {
              date: getTodayKey(),
              timer: formatSeconds(Math.floor((payload.working_hours || 0) * 3600)),
              totalLunchSeconds: (payload.lunch_minutes || 0) * 60,
              totalTeaSeconds: (payload.tea_minutes || 0) * 60,
            };
            saveTodayAttendanceSummary(userId, summary);
            setTodayAttendanceSummary(summary);
            setTimer(summary.timer);
            setHasCheckedOutToday(true);
          }
          fetch(`${BASE_URL}/attendance/history/${userId}`)
            .then((res) => res.json())
            .then((data) => setAttendanceData(data));
        }
      }
    });

    socket.on("leave_update", (payload: any) => {
      // Update leave request list
      setLeaveRequests((prev) => {
        const index = prev.findIndex((l) => l.id === payload.id);
        if (index > -1) {
          const next = [...prev];
          next[index] = payload;
          return next;
        }
        return [payload, ...prev];
      });

      // If the leave belongs to current user, we should update their leave balance in employees state!
      const isCurrentUser = 
        payload.employee_id && (
          String(payload.employee_id) === String(currentEmployee?.employee_id)
        );

      if (isCurrentUser) {
        // Reload employee details from backend to sync balances
        getEmployees(true)
          .then((data) => setEmployees(data))
          .catch((err) => console.error(err));

        // Reload attendance history to sync cancelled/updated leave dates
        const userId = localStorage.getItem("user_id");
        if (userId) {
          fetch(`${BASE_URL}/attendance/history/${userId}`)
            .then((res) => res.json())
            .then((data) => setAttendanceData(data))
            .catch((err) => console.error(err));
        }
      }
    });

    socket.on("shift_update", (payload: any) => {
      if (payload.action === "delete") {
        setShiftRequests((prev) => prev.filter((s) => s.id !== payload.id));
        setManagerShiftRequests((prev) => prev.filter((s) => s.id !== payload.id));
        return;
      }

      // If it belongs to current employee
      if (String(payload.employee_id) === String(currentEmployee?.employee_id)) {
        setShiftRequests((prev) => {
          const index = prev.findIndex((s) => s.id === payload.id);
          if (index > -1) {
            const next = [...prev];
            next[index] = payload;
            return next;
          }
          return [payload, ...prev];
        });
      }

      // If we are their manager
      if (checkManagerMatch(payload.reporting_manager)) {
        setManagerShiftRequests((prev) => {
          const index = prev.findIndex((s) => s.id === payload.id);
          if (index > -1) {
            const next = [...prev];
            next[index] = payload;
            return next;
          }
          return [payload, ...prev];
        });
      }
    });

    socket.on("employee_profile_update", (payload: any) => {
      setEmployees((prev) =>
        prev.map((emp) => (emp.id === payload.id ? { ...emp, ...payload } : emp))
      );
    });

    return () => {
      socket.off("attendance_update");
      socket.off("leave_update");
      socket.off("shift_update");
      socket.off("employee_profile_update");
    };
  }, [currentEmployee, managerName]);

  useEffect(() => {
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const userKey = user?.id ? String(user.id) : (user?.employee_id ? String(user.employee_id) : "user");
    const storageKey = `birthday_popup_shown_${userKey}_${todayStr}`;

    if (
      (birthdayEmployees.length > 0 || anniversaryEmployees.length > 0) &&
      !localStorage.getItem(storageKey)
    ) {
      setBirthdayModal(true);
      localStorage.setItem(storageKey, "true");
    }
  }, [birthdayEmployees, anniversaryEmployees, user]);

  useEffect(() => {
    if (!showNotificationsPanel && !sessionStorage.getItem("attendance_popup_shown")) {
      sessionStorage.setItem("attendance_popup_shown", "true");
    }
  }, [showNotificationsPanel]);

  // Remove auto-close logic for birthday modal as we use a persistent side panel now

  useEffect(() => {
    let interval: NodeJS.Timeout;
    if (isCheckedIn && checkInTime) {
      interval = setInterval(() => {
        const now = new Date().getTime();
        const elapsed = Math.floor((now - checkInTime.getTime()) / 1000);

        // Add currently-running break seconds on top of already-accumulated seconds for sub-timers
        const runningLunch =
          isLunchBreak && lunchStartTime
            ? Math.max(0, Math.floor((now - lunchStartTime.getTime()) / 1000))
            : 0;
        const runningTea =
          isTeaBreak && teaStartTime
            ? Math.max(0, Math.floor((now - teaStartTime.getTime()) / 1000))
            : 0;
        const runningPause =
          isPaused && pausedStartTime
            ? Math.max(0, Math.floor((now - pausedStartTime.getTime()) / 1000))
            : 0;

        const workingSeconds = Math.max(
          elapsed - totalLunchSeconds - runningLunch - totalTeaSeconds - runningTea - totalPausedSeconds - runningPause,
          0,
        );
        const hrs = Math.floor(workingSeconds / 3600);
        const mins = Math.floor((workingSeconds % 3600) / 60);
        const secs = workingSeconds % 60;
        setTimer(
          `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
        );

        if (isLunchBreak && lunchStartTime) {
          const lHrs = Math.floor(runningLunch / 3600);
          const lMins = Math.floor((runningLunch % 3600) / 60);
          const lSecs = runningLunch % 60;
          setLunchTimer(`${lHrs > 0 ? String(lHrs).padStart(2, "0") + ":" : ""}${String(lMins).padStart(2, "0")}:${String(lSecs).padStart(2, "0")}`);
        } else {
          setLunchTimer("");
        }

        if (isTeaBreak && teaStartTime) {
          const tHrs = Math.floor(runningTea / 3600);
          const tMins = Math.floor((runningTea % 3600) / 60);
          const tSecs = runningTea % 60;
          setTeaTimer(`${tHrs > 0 ? String(tHrs).padStart(2, "0") + ":" : ""}${String(tMins).padStart(2, "0")}:${String(tSecs).padStart(2, "0")}`);
        } else {
          setTeaTimer("");
        }

        if (isPaused && pausedStartTime) {
          const pHrs = Math.floor(runningPause / 3600);
          const pMins = Math.floor((runningPause % 3600) / 60);
          const pSecs = runningPause % 60;
          setPausedTimer(`${pHrs > 0 ? String(pHrs).padStart(2, "0") + ":" : ""}${String(pMins).padStart(2, "0")}:${String(pSecs).padStart(2, "0")}`);
        } else {
          setPausedTimer("");
        }

      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [
    isCheckedIn,
    checkInTime,
    isLunchBreak,
    isTeaBreak,
    lunchStartTime,
    teaStartTime,
    totalLunchSeconds,
    totalTeaSeconds,
    isPaused,
    pausedStartTime,
    totalPausedSeconds,
  ]);

  useEffect(() => {
    if (activeTab === "shift") {
      loadShiftRequests();
      loadManagerShiftRequests();
    }
  }, [activeTab]);

  if (isPageLoading) {
    return <BookLoader />;
  }

  return (
    <>
      <style>{`
        @keyframes lightGreenBlink {
          0%, 100% {
            background-color: transparent;
            border-color: transparent;
            color: #4b5563; /* text-neutral-600 */
          }
          50% {
            background-color: #ecfdf5; /* emerald-50 bg like Check In */
            border-color: #10b981;     /* emerald-500 border like Check In */
            color: #047857;            /* emerald-700 text like Check In */
          }
        }
        .animate-green-blink {
          animation: lightGreenBlink 1.5s infinite ease-in-out;
          border: 1px solid transparent; /* default transparent border to prevent layout shifts */
        }
      `}</style>
      {/* Action loading overlay — shown during check-in/check-out API calls */}
      {isActionLoading && <BookLoader />}
      <ConfirmModal
        isOpen={confirmModal}
        onCancel={() => setConfirmModal(false)}
        onConfirm={async () => {
          setConfirmModal(false);
          await handleCheckOut();
        }}
      />

      {pendingEvalPrompt && (
        <EvaluationCheckOutPromptModal
          isOpen={pendingEvalPrompt.isOpen}
          type={pendingEvalPrompt.type || 'employee_eval'}
          periodName={pendingEvalPrompt.periodName}
          dueDateText={pendingEvalPrompt.dueDateText}
          isPreWeekoff={pendingEvalPrompt.isPreWeekoff}
          canCheckOutAnyway={pendingEvalPrompt.canCheckOutAnyway}
          onCompleteNow={() => {
            const tw = pendingEvalPrompt.targetWeek;
            setPendingEvalPrompt(null);
            if (tw) {
              navigate(`/evaluation?week=${tw}`);
            } else {
              navigate("/evaluation");
            }
          }}
          onCheckOutAnyway={async () => {
            setPendingEvalPrompt(null);
            await handleCheckOut();
          }}
          onClose={() => setPendingEvalPrompt(null)}
        />
      )}

      <PopupModal
        popup={popup}
        onClose={() => setPopup({ ...popup, show: false })}
      />

      {birthdayModal && (birthdayEmployees.length > 0 || anniversaryEmployees.length > 0) && (
        <BirthdayModal
          birthdayEmployees={birthdayEmployees}
          anniversaryEmployees={anniversaryEmployees}
          isMyBirthday={isMyBirthday}
          currentEmployee={currentEmployee}
          user={user}
          onClose={() => setBirthdayModal(false)}
          onSendWish={sendBirthdayWish}
          onSendAnniversaryWish={sendAnniversaryWish}
        />
      )}

      <div className="min-h-screen bg-neutral-50">
        <NotificationsPanel
          isOpen={showNotificationsPanel}
          onClose={() => setShowNotificationsPanel(false)}
          birthdayEmployees={birthdayEmployees}
          isMyBirthday={isMyBirthday}
          anniversaryEmployees={anniversaryEmployees}
          isMyAnniversary={isMyAnniversary}
        />

        {/* Sticky Header & Navigation Container */}
        <div className="sticky top-0 z-20 bg-white shadow-sm border-b border-neutral-200">
          {/* Header */}
          <header className="bg-white">
            <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
              <div className="flex items-center justify-between h-16">
                <div className="flex items-center gap-3">
                  {/* {currentEmployee?.employee_id ? (
                    <img
                      src={`${API_URL}/api/employees/image/${currentEmployee.employee_id}`}
                      alt="Profile"
                      className="w-10 h-10 rounded-full object-cover border-2 border-primary-200 shadow-sm"
                      onError={(e) => {
                        e.currentTarget.src = "https://cdn-icons-png.flaticon.com/512/149/149071.png";
                      }}
                    />
                  ) : (
                  <div className="w-10 h-10 bg-primary-500 rounded-lg flex items-center justify-center">
                    <SparklesIcon className="w-6 h-6 text-white" />
                  </div>
                  )} */}
                  <div>
                    <div className="flex items-center gap-2.5">
                      <h1 className="text-xl font-sans font-bold text-neutral-800">
                        Dashboard
                      </h1>
                      {isRefreshing && (
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-primary-50 text-primary-700 border border-primary-200/80">
                          <span className="w-1.5 h-1.5 rounded-full bg-primary-500 animate-ping" />
                          Syncing...
                        </span>
                      )}
                      <span className="w-px h-5 bg-neutral-200" />
                      <span className="text-xl font-sans select-none font-semibold" style={{ letterSpacing: "-0.01em" }}>
                        <span className="peoplehub-typed">{welcomeTyped || '\u00A0'}</span>
                        <span className="peoplehub-cursor" aria-hidden="true" />
                      </span>
                    </div>
                  </div>
                </div>

                {/* Check-In & Break Actions */}
                <div>
                  <DashboardHeaderActions
                    isCheckedIn={isCheckedIn}
                    timer={timer}
                    totalLunchSeconds={totalLunchSeconds}
                    totalTeaSeconds={totalTeaSeconds}
                    isLunchBreak={isLunchBreak}
                    isTeaBreak={isTeaBreak}
                    lunchTimer={lunchTimer}
                    teaTimer={teaTimer}
                    hasCheckedOutToday={hasCheckedOutToday}
                    isOnLeave={isOnApprovedLeaveToday}
                    isShiftChanged={isShiftChangedToday}
                    isShiftLocked={shiftLockStatus.isLocked}
                    shiftLockLabel={shiftLockStatus.label}
                    shiftLockTime={shiftLockStatus.timeLabel}
                    onCheckInOut={() => isCheckedIn ? handleCheckOutAction() : handleCheckInClick()}
                    onLunchBreak={handleLunchBreak}
                    onTeaBreak={handleTeaBreak}
                    isHybrid={["hybrid", "flexible", "pm"].includes((currentEmployee?.work_mode || "").toLowerCase())}
                    isPaused={isPaused}
                    pausedTimer={pausedTimer}
                    onPauseToggle={handlePauseToggle}
                    onOpenNotifications={() => setShowNotificationsPanel(true)}
                  />
                </div>
              </div>
            </div>
          </header>

          {/* Navigation */}
          <nav className="bg-white border-t border-neutral-100">
            <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
              <div className="flex space-x-1 overflow-x-auto py-2">
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  return (
                    <button
                      key={tab.id}
                      onClick={() => navigate("?tab=" + tab.id)}
                      className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all whitespace-nowrap ${
                        activeTab === tab.id
                          ? "bg-primary-50 text-primary-700 border-b-2 border-primary-600"
                          : tab.id === "job-openings" && hasNewJobOpenings
                          ? "text-neutral-700 hover:bg-neutral-50 animate-green-blink"
                          : "text-neutral-600 hover:bg-neutral-50 hover:text-neutral-800"
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      <div className="relative flex items-center">
                        <span>{tab.label}</span>
                        {/* Notifications moved to sidebar */}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </nav>
        </div>

        {/* Main Content */}
        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <motion.div
            key={activeTab}
            variants={containerVariants}
            initial="hidden"
            animate="visible"
            className="space-y-6"
          >
            {activeTab === "overview" && (
              <OverviewTab
                currentEmployee={currentEmployee}
                user={user}
                itemVariants={itemVariants}
              />
            )}
            <Suspense fallback={<BookLoader />}>
              {activeTab === "requests" && (
                <RequestsTab
                  leaveRequests={leaveRequests}
                  currentEmployee={currentEmployee}
                  employees={employees}
                  approvalLeaves={approvalLeaves}
                  totalBalance={totalBalance}
                  itemVariants={itemVariants}
                  onApproveLeave={approveLeave}
                  onRejectLeave={rejectLeave}
                  onCancelLeave={cancelLeave}
                  onSubmitLeave={handleLeaveSubmit}
                  shiftRequests={shiftRequests}
                  managerShiftRequests={managerShiftRequests}
                  onSubmitShift={submitShiftRequest}
                  onApproveShift={approveShift}
                  onRejectShift={rejectShift}
                  onCancelShift={cancelShiftRequest}
                />
              )}
              {activeTab === "attendance" && (
                <AttendanceTab attendanceData={attendanceData} currentEmployee={currentEmployee} />
              )}
              {activeTab === "new-hire" && (
                <NewHireTab employees={employees} />
              )}
              {activeTab === "profile" && <ProfileTab />}
              {activeTab === "payroll" && <EmployeePayrollTab />}
              {activeTab === "job-openings" && <JobOpeningsTab user={user} />}
            </Suspense>
          </motion.div>
        </main>
      </div>

      {pendingClarifications.length > 0 && currentEmployee && (
        <EmployeeClarificationModal
          pendingItems={pendingClarifications}
          userId={Number(currentEmployee.employee_id)}
          onSubmitted={() => loadPendingClarifications()}
        />
      )}

      {showCheckInShiftModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-40 backdrop-blur-sm transition-opacity duration-300">
          <div className="bg-white rounded-3xl p-6 w-full max-w-md shadow-2xl border border-neutral-100 transform scale-100 transition-transform duration-300 flex flex-col gap-4">
            {/* Header */}
            <div className="flex justify-between items-center pb-2.5 border-b border-neutral-100">
              <div>
                <h3 className="text-lg font-bold text-neutral-800 tracking-tight flex items-center gap-2">
                  <span className="text-[18px]">⚙️</span> Today's Attendance Mode
                </h3>
              </div>
              <button
                onClick={() => setShowCheckInShiftModal(false)}
                className="p-1 rounded-full hover:bg-neutral-100 text-neutral-400 hover:text-neutral-600 transition-colors"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M6 18L18 6M6 6l12 12"/>
                </svg>
              </button>
            </div>
            {/* Conditionally render content based on employee's work mode */}
            {(() => {
              const empMode = (currentEmployee?.work_mode || "").toLowerCase();
              const isHybrid = empMode === "hybrid";
              const isFlexible = empMode === "flexible" || empMode === "pm";

              // 1. Flexible Mode: Show WFO vs WFH stacked vertically (one below the other)
              if (isFlexible) {
                return (
                  <div className="flex flex-col gap-3 py-1">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                      Select Attendance Mode
                    </span>

                    <div className="flex flex-col gap-2.5">
                      {/* Work From Office (WFO) */}
                      <div
                        onClick={() => setSelectedWorkModeOpt("Office")}
                        className={`flex items-center gap-3 p-3.5 border rounded-2xl cursor-pointer transition-all duration-200 ${
                          selectedWorkModeOpt === "Office"
                            ? "border-teal-600 bg-teal-50/30 ring-2 ring-teal-100 shadow-xs"
                            : "border-neutral-200 hover:bg-neutral-50/70 hover:border-neutral-300"
                        }`}
                      >
                        <div className="w-10 h-10 rounded-xl bg-teal-100 text-teal-800 flex items-center justify-center text-xl shrink-0">
                          🏢
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="text-[13px] font-bold text-neutral-900 block">
                            Work From Office (WFO)
                          </span>
                          <span className="text-[11px] text-neutral-500 font-semibold block mt-0.5">
                            Working directly from company premises • Auto-Approved
                          </span>
                        </div>
                        {selectedWorkModeOpt === "Office" && (
                          <span className="w-5 h-5 rounded-full bg-teal-700 flex items-center justify-center shrink-0">
                            <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7"/>
                            </svg>
                          </span>
                        )}
                      </div>

                      {/* Work From Home (WFH) */}
                      <div
                        onClick={() => setSelectedWorkModeOpt("WFH")}
                        className={`flex items-center gap-3 p-3.5 border rounded-2xl cursor-pointer transition-all duration-200 ${
                          selectedWorkModeOpt === "WFH"
                            ? "border-teal-600 bg-teal-50/30 ring-2 ring-teal-100 shadow-xs"
                            : "border-neutral-200 hover:bg-neutral-50/70 hover:border-neutral-300"
                        }`}
                      >
                        <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center text-xl shrink-0">
                          🏠
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="text-[13px] font-bold text-neutral-900 block">
                            Work From Home (WFH)
                          </span>
                          <span className="text-[11px] text-neutral-500 font-semibold block mt-0.5">
                            Working remotely from home today • Auto-Approved
                          </span>
                        </div>
                        {selectedWorkModeOpt === "WFH" && (
                          <span className="w-5 h-5 rounded-full bg-teal-700 flex items-center justify-center shrink-0">
                            <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7"/>
                            </svg>
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Actions: Cancel and Confirm */}
                    <div className="flex gap-3 pt-3 border-t border-neutral-100">
                      <button
                        type="button"
                        onClick={() => setShowCheckInShiftModal(false)}
                        className="flex-1 py-2.5 border border-neutral-200 rounded-2xl text-sm font-bold text-neutral-600 hover:bg-neutral-50 hover:text-neutral-800 transition-all duration-200"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConfirmCheckInShift(selectedWorkModeOpt === "WFH" ? "WFH" : "Office")}
                        className="flex-1 py-2.5 bg-teal-800 hover:bg-teal-900 text-white rounded-2xl text-sm font-extrabold shadow-md hover:shadow-lg transition-all duration-200"
                      >
                        Confirm today's mode
                      </button>
                    </div>
                  </div>
                );
              }

              if (isHybrid) {
                return (
                  <>
                    {/* Toggle to change details */}
                    <div className="flex items-center justify-between p-3.5 bg-neutral-50 rounded-2xl border border-neutral-200/60 shadow-xs">
                      <div className="flex flex-col gap-0.5 select-none">
                        <span className="text-[12.5px] font-bold text-neutral-800">
                          Request WFH (Work From Home) today?
                        </span>
                        <span className="text-[10px] text-neutral-450 font-semibold tracking-wide">
                          Toggle on to request WFH for today
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const nextState = !wantsToChangeMode;
                          setWantsToChangeMode(nextState);
                          setSelectedWorkModeOpt(nextState ? "WFH" : "Office");
                        }}
                        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-250 ease-in-out outline-none ${
                          wantsToChangeMode ? 'bg-primary-500 shadow-sm' : 'bg-neutral-300'
                        }`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-md ring-0 transition duration-250 ease-in-out ${
                            wantsToChangeMode ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>

                    {/* Helper text indicating active mode */}
                    {wantsToChangeMode ? (
                      <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center gap-2 text-emerald-800 text-[12px] font-bold shadow-xs">
                        <span>🏠</span> You will request Work From Home (WFH) today.
                      </div>
                    ) : (
                      <div className="p-3 bg-primary-50 border border-primary-200 rounded-2xl flex items-center gap-2 text-primary-800 text-[12px] font-bold shadow-xs">
                        <span>🏢</span> You will check in to Office today.
                      </div>
                    )}

                    <div className="flex flex-col gap-3 pt-2 border-t border-neutral-100">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-neutral-500">Select Shift Timing</span>
                      <div className="grid grid-cols-1 gap-2">
                        {getAvailableShifts().map((opt) => {
                          const isSelected = selectedCheckInShift === opt.name;
                          return (
                            <div
                              key={opt.name}
                              onClick={() => setSelectedCheckInShift(opt.name)}
                              className={`flex items-center gap-3 p-3 border rounded-2xl cursor-pointer transition-all duration-200 ${
                                isSelected
                                  ? "border-primary-500 bg-primary-50/20 ring-2 ring-primary-100 shadow-sm"
                                  : "border-neutral-200 hover:bg-neutral-50/60 hover:border-neutral-300"
                              }`}
                            >
                              <div className="min-w-0 flex-1 flex items-center justify-between">
                                <div>
                                  <span className="text-[13px] font-bold text-neutral-850 block">{opt.name}</span>
                                  <span className="text-[10px] text-neutral-450 font-semibold block mt-0.5">{opt.time}</span>
                                </div>
                                {isSelected && (
                                  <span className="w-4 h-4 rounded-full bg-primary-600 flex items-center justify-center flex-shrink-0">
                                    <svg className="w-2.5 h-2.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7"/>
                                    </svg>
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex gap-3 pt-3 border-t border-neutral-100">
                      <button
                        type="button"
                        onClick={() => setShowCheckInShiftModal(false)}
                        className="flex-1 py-2.5 border border-neutral-200 rounded-2xl text-sm font-bold text-neutral-600 hover:bg-neutral-50 hover:text-neutral-800 transition-all duration-200"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConfirmCheckInShift()}
                        className="flex-1 py-2.5 bg-primary-600 hover:bg-primary-700 text-white rounded-2xl text-sm font-extrabold shadow-md hover:shadow-lg transition-all duration-200"
                      >
                        Confirm today's mode
                      </button>
                    </div>
                  </>
                );
              } else {
                // Non-Hybrid Employees: Only show the three shifts directly
                return (
                  <>
                    <div className="flex flex-col gap-3">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-neutral-500">Select Shift Timing</span>
                      <div className="grid grid-cols-1 gap-2">
                        {getAvailableShifts().map((opt) => {
                          const isSelected = selectedCheckInShift === opt.name;
                          return (
                            <div
                              key={opt.name}
                              onClick={() => setSelectedCheckInShift(opt.name)}
                              className={`flex items-center gap-3 p-3 border rounded-2xl cursor-pointer transition-all duration-200 ${
                                isSelected
                                  ? "border-primary-500 bg-primary-50/20 ring-2 ring-primary-100 shadow-sm"
                                  : "border-neutral-200 hover:bg-neutral-50/60 hover:border-neutral-300"
                              }`}
                            >
                              <div className="min-w-0 flex-1 flex items-center justify-between">
                                <div>
                                  <span className="text-[13px] font-bold text-neutral-850 block">{opt.name}</span>
                                  <span className="text-[10px] text-neutral-450 font-semibold block mt-0.5">{opt.time}</span>
                                </div>
                                {isSelected && (
                                  <span className="w-4 h-4 rounded-full bg-primary-600 flex items-center justify-center flex-shrink-0">
                                    <svg className="w-2.5 h-2.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7"/>
                                    </svg>
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex gap-3 pt-3 border-t border-neutral-100">
                      <button
                        type="button"
                        onClick={() => setShowCheckInShiftModal(false)}
                        className="flex-1 py-2.5 border border-neutral-200 rounded-2xl text-sm font-bold text-neutral-600 hover:bg-neutral-50 hover:text-neutral-800 transition-all duration-200"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConfirmCheckInShift()}
                        className="flex-1 py-2.5 bg-primary-600 hover:bg-primary-700 text-white rounded-2xl text-sm font-extrabold shadow-md hover:shadow-lg transition-all duration-200"
                      >
                        Confirm today's mode
                      </button>
                    </div>
                  </>
                );
              }
            })()}
          </div>
        </div>
      )}
      {wagesConfirmData && (
        <ConfirmDialog
          isOpen={wagesConfirmData.isOpen}
          title="Consider as One Day Wages?"
          message={`Today is a ${wagesConfirmData.reason}. Do you want to consider this check-in as One Day Wages?`}
          variant="info"
          confirmLabel="Yes, Request"
          cancelLabel="Cancel"
          onConfirm={handleWagesConfirm}
          onCancel={handleWagesCancel}
          onClose={handleWagesClose}
        />
      )}
    </>
  );
};

export default EmployeeDashboardPage;
