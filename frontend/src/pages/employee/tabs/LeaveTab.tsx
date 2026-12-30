import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import axios from 'axios';
import { BASE_API_URL } from '../../../config/api';
import { formatDateStr } from '../../../utils/date';
import {
  PlusIcon,
  CalendarIcon,
  ClockIcon,
  CheckIcon,
  XMarkIcon,
  ArrowPathIcon,
  PencilIcon,
  UserIcon,
  ShieldCheckIcon,
  DocumentArrowUpIcon,
  InformationCircleIcon,
  ArrowRightIcon,
  DocumentTextIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FunnelIcon,
  Squares2X2Icon,
  ListBulletIcon,
  SparklesIcon,
  BuildingOfficeIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  UserMinusIcon
} from '@heroicons/react/24/outline';
import { getStatusColor } from '../utils/employeeHelpers';

import { Button } from '../../../components/ui/Button';
import { Card } from '../../../components/ui/Card';
import { Modal, ConfirmDialog } from '../../../components/ui/Modal';
import { TimePicker } from '../../../components/ui/TimePicker';
import { DatePicker } from '../../../components/ui/DatePicker';

const leaveReasons: Record<string, string[]> = {
  "Sick Leave": ["Fever", "Headache", "Cold", "Food Poisoning", "Medical Checkup", "Hospital Visit", "Others"],
  "Casual Leave": ["Personal Work", "Family Function", "Marriage", "Bank Work", "Travel", "Others"],
  "Earned Leave": ["Vacation", "Family Trip", "Festival", "Personal Time", "Others"],
  "Privilege Leave": ["Vacation", "Family Trip", "Festival", "Personal Time", "Planned Leave", "Others"],
  "Unpaid Leave": ["Emergency", "Personal Reasons", "Extended Vacation", "Others"],
  "Comp Off": ["Worked on Holiday", "Worked on Weekend", "Extra Hours Compensation", "Others"],
  "Maternity Leave": ["Maternity", "Post-natal Care", "Others"],
  "Paternity Leave": ["Paternity", "Child Care", "Others"],
};

// Generic fallback reasons shown when a leave type has no specific reason list
const genericLeaveReasons = ["Emergency", "Personal Reasons", "Family Reasons", "Medical", "Travel", "Others"];

const permissionReasons = [
  "Personal Emergency",
  "Medical Appointment",
  "Accident",
  "Family Emergency",
  "Official Work",
  "Others",
];

interface LeaveTabProps {
  mode?: "all" | "leave" | "permission";
  leaveRequests: any[];
  currentEmployee: any;
  employees: any[];
  approvalLeaves: any[];
  totalBalance: number;
  itemVariants: any;
  onApprove: (id: number) => void;
  onReject: (id: number) => void;
  onCancel: (id: number) => void;
  onSubmitLeave: (e: React.FormEvent, leaveForm: any, editingLeave: any) => void;
}

const getResolvedStatus = (req: any) => {
  if (req.status === "Cancelled") return "Cancelled";
  if (req.status === "Rejected") return "Rejected";

  const today = new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60000).toISOString().split("T")[0];
  const isPermission = req.request_type === "Permission";

  const checkIsCompleted = () => {
    if (!isPermission) {
      if (!req.to_date) return false;
      return req.to_date < today;
    }
    if (!req.permission_date) return false;
    if (req.permission_date < today) return true;
    if (req.permission_date > today) return false;
    if (req.permission_date === today && req.to_time) {
      const now = new Date();
      const currentHrs = now.getHours();
      const currentMins = now.getMinutes();
      const match = req.to_time.match(/(\d+):(\d+)\s*(AM|PM|am|pm)?/i);
      if (match) {
        let hrs = parseInt(match[1]);
        const mins = parseInt(match[2]);
        const ampm = match[3];
        if (ampm) {
          if (ampm.toLowerCase() === 'pm' && hrs < 12) hrs += 12;
          if (ampm.toLowerCase() === 'am' && hrs === 12) hrs = 0;
        }
        if (currentHrs > hrs) return true;
        if (currentHrs === hrs && currentMins >= mins) return true;
      }
    }
    return false;
  };

  const isCompleted = checkIsCompleted();

  if (isCompleted) {
    if (req.status === "Pending") return "Out of Date";
    if (req.status === "Approved") return "Approved";
  }

  const checkIsInProgress = () => {
    if (req.status !== "Approved") return false;
    if (isPermission) {
      if (req.permission_date !== today) return false;
      let isStarted = false;
      if (req.from_time) {
        const now = new Date();
        const currentHrs = now.getHours();
        const currentMins = now.getMinutes();
        const matchFrom = req.from_time.match(/(\d+):(\d+)\s*(AM|PM|am|pm)?/i);
        if (matchFrom) {
          let hrsFrom = parseInt(matchFrom[1]);
          const minsFrom = parseInt(matchFrom[2]);
          const ampmFrom = matchFrom[3];
          if (ampmFrom) {
            if (ampmFrom.toLowerCase() === 'pm' && hrsFrom < 12) hrsFrom += 12;
            if (ampmFrom.toLowerCase() === 'am' && hrsFrom === 12) hrsFrom = 0;
          }
          if (currentHrs > hrsFrom || (currentHrs === hrsFrom && currentMins >= minsFrom)) {
            isStarted = true;
          }
        }
      }
      return isStarted && !isCompleted;
    } else {
      return req.from_date && req.to_date && today >= req.from_date && today <= req.to_date;
    }
  };

  // if (checkIsInProgress()) return "In Progress";

  return req.status;
};

const LeaveTab: React.FC<LeaveTabProps> = ({
  mode = "all",
  leaveRequests, currentEmployee, employees, approvalLeaves,
  totalBalance, itemVariants, onApprove, onReject, onCancel, onSubmitLeave,
}) => {
  const [showLeaveForm, setShowLeaveForm] = useState(false);
  const [editingLeave, setEditingLeave] = useState<any>(null);
  const [leaveTab, setLeaveTab] = useState("myRequests");
  const [activeRequestDetails, setActiveRequestDetails] = useState<number | null>(null);
  const [cancelLeaveId, setCancelLeaveId] = useState<number | null>(null);

  const BASE_URL = `${BASE_API_URL}/api`;

  const [leavePolicies, setLeavePolicies] = useState<any[]>([]);
  const [employeeBalances, setEmployeeBalances] = useState<any[]>([]);

  const fetchPoliciesAndBalances = async () => {
    try {
      const resPolicies = await axios.get(`${BASE_URL}/leaves/policies`);
      setLeavePolicies(resPolicies.data);
      if (currentEmployee?.employee_id) {
        const resBalances = await axios.get(`${BASE_URL}/leaves/balances/${currentEmployee.employee_id}`);
        setEmployeeBalances(resBalances.data);
      }
    } catch (err) {
      console.error("Failed to load policies or balances", err);
    }
  };

  useEffect(() => {
    fetchPoliciesAndBalances();
  }, [currentEmployee, leaveRequests]);
  const [validationError, setValidationError] = useState<{
    title: string;
    message: string;
    type: "limit" | "insufficient" | "confirm";
    onConfirm?: () => void;
  } | null>(null);

  interface LeaveFormState {
    requestType: "Leave" | "Permission";
    leaveType: string;
    leaveDuration: string;
    fromDate: string;
    toDate: string;
    permissionDate: string;
    fromTime: string;
    toTime: string;
    totalDays: number;
    reason: string;
    reportingManager: string;
    handoverTo: string;
    attachment: any;
  }

  const [leaveForm, setLeaveForm] = useState<LeaveFormState>({
    requestType: mode === "permission" ? "Permission" : "Leave",
    leaveType: "",
    leaveDuration: "Full Day",
    fromDate: "",
    toDate: "",
    permissionDate: "",
    fromTime: "",
    toTime: "",
    totalDays: 0,
    reason: "",
    reportingManager: "",
    handoverTo: "",
    attachment: null,
  });

  useEffect(() => {
    if (!editingLeave) {
      setLeaveForm((prev) => ({
        ...prev,
        requestType: mode === "permission" ? "Permission" : "Leave",
      }));
    }
  }, [mode, showLeaveForm, editingLeave]);

  const user = JSON.parse(localStorage.getItem("user") || "{}");

  const canApproveLeaves =
    ["admin", "manager", "hr"].includes(
      (user?.access_level || "").toLowerCase()
    );



  // ── Timeline & Calendar View States ─────────────────────────────────────
  const todayObj = new Date();
  const [selectedMonth, setSelectedMonth] = useState<number>(todayObj.getMonth() + 1);
  const [selectedYear, setSelectedYear] = useState<number>(todayObj.getFullYear());
  const [statusFilter, setStatusFilter] = useState<string>("All");
  const [typeFilter, setTypeFilter] = useState<string>("All");
  const [timelineTab, setTimelineTab] = useState<"timeline" | "holidays">("timeline");

  const [monthlyHolidaysData, setMonthlyHolidaysData] = useState<any[]>([]);
  const [monthlyScheduleData, setMonthlyScheduleData] = useState<any[]>([]);
  const [allYearHolidays, setAllYearHolidays] = useState<any[]>([]);
  const [workingDayOverrides, setWorkingDayOverrides] = useState<string[]>([]);

  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  // Fetch published holidays for the selected month & year
  useEffect(() => {
    const fetchHolidays = async () => {
      try {
        const token = localStorage.getItem("token");
        const res = await fetch(`${BASE_URL}/employee/holidays?month=${selectedMonth}&year=${selectedYear}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const data = await res.json();
        setMonthlyHolidaysData(data.current_month_holidays || []);
        setMonthlyScheduleData(data.current_month_schedule || []);
        if (data.published_holidays) {
          setAllYearHolidays(data.published_holidays);
        }
        if (data.working_day_overrides) {
          setWorkingDayOverrides(data.working_day_overrides);
        } else if (data.overrides) {
          const wOver = data.overrides
            .filter((o: any) => o.override_type === "Working Day")
            .map((o: any) => o.date);
          setWorkingDayOverrides(wOver);
        }
      } catch (err) {
        console.error("Failed to fetch holidays for timeline:", err);
      }
    };
    fetchHolidays();
  }, [selectedMonth, selectedYear]);

  // Filter employee's own leave requests
  const myRequests = React.useMemo(() => {
    const ownerRequests = leaveRequests.filter((req: any) => String(req.employee_id) === String(currentEmployee?.employee_id));
    if (mode === "leave") {
      return ownerRequests.filter((req: any) => req.request_type === "Leave");
    }
    if (mode === "permission") {
      return ownerRequests.filter((req: any) => req.request_type === "Permission");
    }
    return ownerRequests;
  }, [leaveRequests, currentEmployee, mode]);

  // Collect all dates where the employee already has a pending or approved leave request
  const myAppliedLeaveDates = React.useMemo(() => {
    const dates = new Set<string>();
    const ownerRequests = leaveRequests.filter((req: any) => String(req.employee_id) === String(currentEmployee?.employee_id));
    ownerRequests.forEach((req: any) => {
      if (req.status === "Approved" || req.status === "Pending") {
        if (req.request_type === "Leave" && req.from_date && req.to_date) {
          let curr = new Date(req.from_date);
          const end = new Date(req.to_date);
          while (curr <= end) {
            const yyyy = curr.getFullYear();
            const mm = String(curr.getMonth() + 1).padStart(2, "0");
            const dd = String(curr.getDate()).padStart(2, "0");
            const dateStr = `${yyyy}-${mm}-${dd}`;
            dates.add(dateStr);
            curr.setDate(curr.getDate() + 1);
          }
        }
      }
    });
    return Array.from(dates);
  }, [leaveRequests, currentEmployee]);

  const activeLeavePolicies = React.useMemo(() => {
    const userGender = (currentEmployee?.gender || "").trim().toLowerCase();
    const rawPolicies = leavePolicies.filter(pol => {
      const polGender = (pol.applicable_gender || "All").trim().toLowerCase();
      return polGender === "all" || polGender === userGender;
    });

    const hasClSl = rawPolicies.some(p => p.leave_type.toLowerCase() === "cl/sl");
    if (hasClSl) {
      return rawPolicies.filter(p => !["sick leave", "casual leave"].includes(p.leave_type.toLowerCase()));
    }
    return rawPolicies;
  }, [leavePolicies, currentEmployee?.gender]);

  // Calculate active permission cycle and balance
  const permissionBalanceInfo = React.useMemo(() => {
    // Helper to parse YYYY-MM-DD safely at local midnight
    const parseLocalDate = (dateStr: string) => {
      const parts = dateStr.split("-");
      if (parts.length === 3) {
        return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      }
      return new Date(dateStr);
    };

    // Helper to compute cycle boundaries for any reference date
    const getCycleBounds = (refDate: Date) => {
      const year = refDate.getFullYear();
      const month = refDate.getMonth();
      const day = refDate.getDate();
      let startYear = year, startMonth = month, endYear = year, endMonth = month;
      if (day >= 25) {
        startMonth = month;
        endMonth = month + 1;
        if (endMonth > 11) { endMonth = 0; endYear = year + 1; }
      } else {
        startMonth = month - 1;
        endMonth = month;
        if (startMonth < 0) { startMonth = 11; startYear = year - 1; }
      }
      return {
        cycleStart: new Date(startYear, startMonth, 25),
        cycleEnd: new Date(endYear, endMonth, 24, 23, 59, 59),
      };
    };

    const formatCycleDate = (d: Date) =>
      d.toLocaleDateString("en-IN", { month: "short", day: "numeric", year: "numeric" });

    const limitMinutes = 120;

    const formatDuration = (totalMins: number) => {
      const hrs = Math.floor(totalMins / 60);
      const mins = totalMins % 60;
      return `${hrs} hr${hrs !== 1 ? "s" : ""} ${String(mins).padStart(2, "0")} min${mins !== 1 ? "s" : ""}`;
    };

    const calcPermissionMinutes = (cycleStart: Date, cycleEnd: Date) => {
      let approvedMins = 0;
      let pendingMins = 0;
      myRequests
        .filter((req: any) => {
          if (req.request_type !== "Permission") return false;
          if (req.status !== "Approved" && req.status !== "Pending") return false;
          if (!req.permission_date || !req.from_time || !req.to_time) return false;
          const pd = parseLocalDate(req.permission_date);
          return pd >= cycleStart && pd <= cycleEnd;
        })
        .forEach((req: any) => {
          const [fh, fm] = req.from_time.split(":").map(Number);
          const [th, tm] = req.to_time.split(":").map(Number);
          if (!isNaN(fh) && !isNaN(fm) && !isNaN(th) && !isNaN(tm)) {
            const diff = (th * 60 + tm) - (fh * 60 + fm);
            if (diff > 0) {
              if (req.status === "Approved") approvedMins += diff;
              else if (req.status === "Pending") pendingMins += diff;
            }
          }
        });
      return { approvedMins, pendingMins, totalMins: approvedMins + pendingMins };
    };

    // --- Determine which cycle to DISPLAY on the card ---
    // Strategy: find the cycle that has approved/pending permissions closest to / including the latest permission.
    const today = new Date();
    const { cycleStart: todayCycleStart, cycleEnd: todayCycleEnd } = getCycleBounds(today);

    // Find the latest permission date
    let latestPermDate: Date | null = null;
    myRequests.forEach((req: any) => {
      if (req.request_type === "Permission" && (req.status === "Approved" || req.status === "Pending") && req.permission_date) {
        const pd = parseLocalDate(req.permission_date);
        if (!latestPermDate || pd > latestPermDate) latestPermDate = pd;
      }
    });

    // Use the latest permission date's cycle for display if it's in the future
    let displayCycleStart = todayCycleStart;
    let displayCycleEnd = todayCycleEnd;
    if (latestPermDate) {
      const { cycleStart: lpCycleStart, cycleEnd: lpCycleEnd } = getCycleBounds(latestPermDate);
      if (lpCycleStart > todayCycleStart) {
        const { totalMins } = calcPermissionMinutes(lpCycleStart, lpCycleEnd);
        if (totalMins > 0) {
          displayCycleStart = lpCycleStart;
          displayCycleEnd = lpCycleEnd;
        }
      }
    }

    // If a permission date is actively selected in the form, show THAT cycle
    if (leaveForm.requestType === "Permission" && leaveForm.permissionDate) {
      const parsed = parseLocalDate(leaveForm.permissionDate);
      if (!isNaN(parsed.getTime())) {
        const { cycleStart: formCs, cycleEnd: formCe } = getCycleBounds(parsed);
        displayCycleStart = formCs;
        displayCycleEnd = formCe;
      }
    }

    const cycleStr = `${formatCycleDate(displayCycleStart)} - ${formatCycleDate(displayCycleEnd)}`;
    const { approvedMins, pendingMins, totalMins } = calcPermissionMinutes(displayCycleStart, displayCycleEnd);
    const remainingMinutes = Math.max(0, limitMinutes - totalMins);

    return {
      cycleStr,
      limitStr: formatDuration(limitMinutes),
      approvedStr: formatDuration(approvedMins),
      pendingStr: formatDuration(pendingMins),
      remainingStr: formatDuration(remainingMinutes),
      remainingMinutes,
      approvedMinutes: approvedMins,
      pendingMinutes: pendingMins,
      // Expose helper for validation: get remaining for any given permission date including pending
      getRemainingForDate: (permDateStr: string) => {
        if (!permDateStr) return remainingMinutes;
        const parsed = parseLocalDate(permDateStr);
        if (isNaN(parsed.getTime())) return remainingMinutes;
        const { cycleStart: cs, cycleEnd: ce } = getCycleBounds(parsed);
        const { totalMins: usedAndPending } = calcPermissionMinutes(cs, ce);
        return Math.max(0, limitMinutes - usedAndPending);
      },
    };
  }, [myRequests, leaveForm.requestType, leaveForm.permissionDate]);

  const todayStr = new Date().toISOString().split("T")[0];

  const upcomingLeaveRequests = React.useMemo(() => {
    return myRequests.filter((req: any) => {
      const matchStatus = statusFilter === "All" || req.status === statusFilter;
      const matchType = typeFilter === "All" || req.leave_type === typeFilter;
      if (!matchStatus || !matchType) return false;

      const dateStr = req.request_type === "Permission" ? req.permission_date : req.from_date;
      return (req.status === "Pending" || req.status === "Approved") && dateStr >= todayStr;
    }).sort((a: any, b: any) =>
      new Date(a.from_date || a.permission_date).getTime() -
      new Date(b.from_date || b.permission_date).getTime()
    );
  }, [myRequests, statusFilter, typeFilter, todayStr]);

  const leaveHistoryRequests = React.useMemo(() => {
    const requests = myRequests.filter((req: any) => {
      const matchStatus = statusFilter === "All" || req.status === statusFilter;
      const matchType = typeFilter === "All" || req.leave_type === typeFilter;
      if (!matchStatus || !matchType) return false;
      const dateStr = req.request_type === "Permission" ? req.permission_date : (req.to_date || req.from_date);
      return dateStr <= todayStr || req.status === "Cancelled" || req.status === "Rejected";
    });

    return requests.sort((a: any, b: any) => {
      const dateA = a.from_date || a.permission_date || "";
      const dateB = b.from_date || b.permission_date || "";
      return new Date(dateB).getTime() - new Date(dateA).getTime();
    });
  }, [myRequests, statusFilter, typeFilter, todayStr]);

  const upcomingLeaves = React.useMemo(() => {
    return myRequests.filter((req: any) => {
      // Use the END date: a leave that has started but not ended (e.g. 30 Dec - 04 Jan seen on 30 Dec)
      // stays here until it finishes. History takes end date <= today, so each leave is in exactly one list.
      const dateStr = req.request_type === "Permission" ? req.permission_date : (req.to_date || req.from_date);
      return (req.status === "Pending" || req.status === "Approved") && dateStr > todayStr && req.status !== "Cancelled" && req.status !== "Rejected";
    }).sort((a: any, b: any) => {
      const dateA = a.from_date || a.permission_date || "";
      const dateB = b.from_date || b.permission_date || "";
      return new Date(dateA).getTime() - new Date(dateB).getTime();
    });
  }, [myRequests, todayStr]);

  const upcomingCompanyHolidays = React.useMemo(() => {
    const upcoming = allYearHolidays.filter((h: any) => h.date >= todayStr);
    return upcoming.sort((a: any, b: any) => a.date.localeCompare(b.date));
  }, [allYearHolidays, todayStr]);

  // Generate 35-42 days grid for monthly calendar
  const calendarGridDays = React.useMemo(() => {
    const daysInMonth = new Date(selectedYear, selectedMonth, 0).getDate();
    const firstDayOfWeek = new Date(selectedYear, selectedMonth - 1, 1).getDay();

    const prevMonthNum = selectedMonth - 1 === 0 ? 12 : selectedMonth - 1;
    const prevMonthYear = selectedMonth - 1 === 0 ? selectedYear - 1 : selectedYear;
    const daysInPrevMonth = new Date(prevMonthYear, prevMonthNum, 0).getDate();

    const days: any[] = [];

    // Previous month trailing days
    for (let i = firstDayOfWeek - 1; i >= 0; i--) {
      const dayNum = daysInPrevMonth - i;
      const dateStr = `${prevMonthYear}-${String(prevMonthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      days.push({ day: dayNum, dateStr, isCurrentMonth: false, year: prevMonthYear, month: prevMonthNum });
    }

    // Current month days
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      days.push({ day: d, dateStr, isCurrentMonth: true, year: selectedYear, month: selectedMonth });
    }

    // Next month leading days to round up to complete weeks
    const nextMonthNum = selectedMonth + 1 > 12 ? 1 : selectedMonth + 1;
    const nextMonthYear = selectedMonth + 1 > 12 ? selectedYear + 1 : selectedYear;
    const totalSlots = Math.ceil(days.length / 7) * 7;
    const remaining = totalSlots - days.length;

    for (let n = 1; n <= remaining; n++) {
      const dateStr = `${nextMonthYear}-${String(nextMonthNum).padStart(2, '0')}-${String(n).padStart(2, '0')}`;
      days.push({ day: n, dateStr, isCurrentMonth: false, year: nextMonthYear, month: nextMonthNum });
    }

    return days;
  }, [selectedYear, selectedMonth]);

  useEffect(() => {
    if (leaveForm.fromDate && leaveForm.toDate) {
      const fromDate = new Date(leaveForm.fromDate);
      const toDate = new Date(leaveForm.toDate);

      let totalDays = 0;
      let curr = new Date(fromDate);
      const holidayDates = new Set(allYearHolidays.map((h: any) => h.date));

      while (curr <= toDate) {
        const dayOfWeek = curr.getDay(); // 0 = Sunday, 6 = Saturday
        const yyyy = curr.getFullYear();
        const mm = curr.getMonth();
        const dd = curr.getDate();
        const dateStr = `${yyyy}-${String(mm + 1).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;

        const isWeekoff = (() => {
          if (workingDayOverrides.includes(dateStr)) return false; // Compensatory working day override!
          if (dayOfWeek === 0) return true; // Sunday
          if (dayOfWeek === 6) { // Saturday
            let satCount = 0;
            for (let d = 1; d <= dd; d++) {
              if (new Date(yyyy, mm, d).getDay() === 6) {
                satCount++;
              }
            }
            return satCount === 2 || satCount === 4;
          }
          return false;
        })();

        if (!isWeekoff && !holidayDates.has(dateStr)) {
          totalDays++;
        }

        curr.setDate(curr.getDate() + 1);
      }

      let calculatedFromTime = leaveForm.fromTime;
      let calculatedToTime = leaveForm.toTime;
      if (leaveForm.requestType === "Leave") {
        if (leaveForm.leaveDuration === "First Half") {
          totalDays = totalDays > 0 ? 0.5 : 0;
          calculatedFromTime = "09:00";
          calculatedToTime = "13:30";
        } else if (leaveForm.leaveDuration === "Second Half") {
          totalDays = totalDays > 0 ? 0.5 : 0;
          calculatedFromTime = "13:30";
          calculatedToTime = "18:00";
        } else {
          calculatedFromTime = "";
          calculatedToTime = "";
        }
      }

      setLeaveForm(prev => ({
        ...prev,
        totalDays: totalDays > 0 ? totalDays : 0,
        fromTime: calculatedFromTime,
        toTime: calculatedToTime
      }));
    }
  }, [leaveForm.fromDate, leaveForm.toDate, leaveForm.leaveDuration, leaveForm.requestType, allYearHolidays]);

  const resetLeaveForm = () => {
    setLeaveForm({
      requestType: (mode === "permission" ? "Permission" : "Leave") as "Leave" | "Permission",
      leaveType: "",
      leaveDuration: "Full Day",
      fromDate: "",
      toDate: "",
      permissionDate: "",
      fromTime: "",
      toTime: "",
      totalDays: 0,
      reason: "",
      reportingManager: "",
      handoverTo: "",
      attachment: null,
    });
  };

  const editLeave = (leave: any) => {
    let dur = "Full Day";
    let cleanReason = leave.reason || "";
    if (leave.total_days != null && Number(leave.total_days) <= 0.5) {
      if (cleanReason.includes(" (First Half)")) {
        dur = "First Half";
        cleanReason = cleanReason.replace(" (First Half)", "");
      } else if (cleanReason.includes(" (Second Half)")) {
        dur = "Second Half";
        cleanReason = cleanReason.replace(" (Second Half)", "");
      } else {
        dur = "First Half"; // default fallback
      }
    }
    setLeaveForm({
      requestType: (leave.request_type || "Leave") as "Leave" | "Permission",
      leaveType: leave.leave_type || "",
      leaveDuration: dur,
      fromDate: leave.from_date || "",
      toDate: leave.to_date || "",
      permissionDate: leave.permission_date || "",
      fromTime: leave.from_time || "",
      toTime: leave.to_time || "",
      totalDays: leave.total_days || 0,
      reason: cleanReason,
      reportingManager: leave.reporting_manager || "",
      handoverTo: leave.handover_to || "",
      attachment: null,
    });
    setEditingLeave(leave);
    setShowLeaveForm(true);
  };

  // Helper to fetch available balance for a category
  const getAvailableBalance = (leaveType: string, defaultLimit: number) => {
    const bal = employeeBalances.find(b => b.leave_type.toLowerCase() === leaveType.toLowerCase());
    if (bal !== undefined) return bal.available;
    return defaultLimit;
  };

  // Helper to fetch pending days
  const getPendingDays = (leaveType: string) => {
    return leaveRequests
      .filter((req: any) =>
        String(req.employee_id) === String(currentEmployee?.employee_id) &&
        req.status === "Pending" &&
        (req.leave_type || "").toLowerCase() === leaveType.toLowerCase()
      )
      .reduce((sum: number, req: any) => sum + (Number(req.total_days) || 0), 0);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    const submitPayload = () => {
      const payload = {
        ...leaveForm,
        request_type: leaveForm.requestType,
        leave_type: leaveForm.leaveType === "Earned Leave" ? "Privilege Leave" : leaveForm.leaveType,
        permission_date: leaveForm.permissionDate,
        from_time: leaveForm.fromTime,
        to_time: leaveForm.toTime,
      };
      onSubmitLeave(e, payload, editingLeave);
      setShowLeaveForm(false);
      setEditingLeave(null);
      resetLeaveForm();
    };

    if (leaveForm.requestType === "Leave") {
      const type = (leaveForm.leaveType || "").trim().toLowerCase();
      const requested = leaveForm.totalDays || 0;

      if (type !== "loss of pay") {
        const matchedPolicy = leavePolicies.find(p => p.leave_type.toLowerCase() === type);
        const yearlyMax = matchedPolicy ? matchedPolicy.yearly_limit : (type === "privilege leave" || type === "earned leave" ? 15 : 6);
        const available = getAvailableBalance(leaveForm.leaveType, yearlyMax) - getPendingDays(leaveForm.leaveType);

        if (type) {
          const activeAvailable = Math.max(0, available);
          if (requested > activeAvailable || available <= 0) {
            const lop = requested - activeAvailable;
            setValidationError({
              type: "confirm",
              title: available <= 0 ? "Leave Limit Reached" : "Insufficient Leave Balance",
              message: `Requested: ${requested} Days, Available: ${activeAvailable} Days. So ${lop} day${lop > 1 ? "s are" : " is"} LOP. Are you sure you want to apply for leave?`,
              onConfirm: () => {
                setValidationError(null);
                submitPayload();
              }
            });
            return;
          }
        }
      }
    } else if (leaveForm.requestType === "Permission") {
      if (!leaveForm.permissionDate || !leaveForm.fromTime || !leaveForm.toTime) {
        setValidationError({
          type: "insufficient",
          title: "Missing Required Fields",
          message: "Please fill in the permission date, from time, and to time."
        });
        return;
      }

      if (myAppliedLeaveDates.includes(leaveForm.permissionDate)) {
        setValidationError({
          type: "insufficient",
          title: "Already on Leave",
          message: "You cannot apply for a permission request on a day you already have a pending or approved leave."
        });
        return;
      }

      // Block duplicate Pending or Approved permission on same day (frontend guard)
      const existingPermission = leaveRequests.find((req: any) =>
        String(req.employee_id) === String(currentEmployee?.employee_id) &&
        req.request_type === "Permission" &&
        (req.status === "Pending" || req.status === "Approved") &&
        req.permission_date === leaveForm.permissionDate
      );

      if (existingPermission) {
        const statusLabel = existingPermission.status.toLowerCase();
        setValidationError({
          type: "insufficient",
          title: "Permission Already Exists",
          message: `You already have an ${statusLabel} permission request for ${leaveForm.permissionDate}. Only one permission request per day is allowed.`
        });
        return;
      }

      const [fh, fm] = leaveForm.fromTime.split(":").map(Number);
      const [th, tm] = leaveForm.toTime.split(":").map(Number);
      const requestedMinutes = (th * 60 + tm) - (fh * 60 + fm);

      if (requestedMinutes <= 0) {
        setValidationError({
          type: "insufficient",
          title: "Invalid Permission Duration",
          message: "From time must be earlier than To time."
        });
        return;
      }

      if (requestedMinutes !== 60) {
        setValidationError({
          type: "insufficient",
          title: "Invalid Permission Duration",
          message: "Permission duration must be exactly 1 hour."
        });
        return;
      }

      // Use cycle-accurate remaining for the selected permission date
      const remainingForDate = permissionBalanceInfo.getRemainingForDate(leaveForm.permissionDate);
      if (requestedMinutes > remainingForDate) {
        setValidationError({
          type: "insufficient",
          title: "Insufficient Permission Balance",
          message: `Requested permission duration is ${Math.floor(requestedMinutes / 60)} hrs ${requestedMinutes % 60} mins (${requestedMinutes} minutes). Your remaining monthly permission balance is only ${Math.floor(remainingForDate / 60)} hrs ${remainingForDate % 60} mins (${remainingForDate} minutes). Please select a shorter duration.`
        });
        return;
      }
    }

    submitPayload();
  };

  // Find active requests (Pending) for live status tracking
  const activeRequests = leaveRequests.filter((req: any) => {
    const isOwner = String(req.employee_id) === String(currentEmployee?.employee_id);
    if (!isOwner) return false;
    if (mode === "leave" && req.request_type !== "Leave") return false;
    if (mode === "permission" && req.request_type !== "Permission") return false;
    return req.status === "Pending";
  });

  return (
    <>
      {/* Title Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="text-xl font-bold text-neutral-800 tracking-tight flex items-center gap-2">
            {mode === "leave" ? "Leave Requests" : mode === "permission" ? "Permission Requests" : "Leave & Permission Management"}
          </h1>
          <p className="text-sm text-neutral-500 mt-1">
            {mode === "leave" ? "Apply, track, and manage your leave requests and balances" : mode === "permission" ? "Apply, track, and manage your hourly permission balances" : "Apply, track, and manage your leave requests and permission balances"}
          </p>
        </div>
        <Button
          icon={PlusIcon}
          onClick={() => setShowLeaveForm(true)}
          className="bg-primary-600 hover:bg-primary-700 text-white shadow-md hover:shadow-lg transition-all duration-200 px-5 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-2"
        >
          {mode === "leave" ? "Apply Leave" : mode === "permission" ? "Apply Permission" : "Apply New Request"}
        </Button>
      </div>

      {/* Leave Balance Grid Section */}
      {mode !== "permission" && (
        <motion.div
          variants={itemVariants}
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5 mb-6"
        >
          {(() => {
            const policiesList = activeLeavePolicies;

            const dynamicCards = policiesList.map((pol) => {
              const available = getAvailableBalance(pol.leave_type, pol.yearly_limit);

              const displayAvailable = Math.max(0, available);

              // Calculate approved days (paid portion only)
              const approvedPaidDays = myRequests
                .filter((req: any) =>
                  req.status === "Approved" &&
                  req.request_type === "Leave" &&
                  (req.leave_type || "").toLowerCase() === pol.leave_type.toLowerCase()
                )
                .reduce((sum: number, req: any) => sum + (Number(req.total_days) || 0), 0);

              // Calculate all approved days (including LOP portion)
              const approvedAllDays = myRequests
                .filter((req: any) => {
                  if (req.status !== "Approved" || req.request_type !== "Leave") return false;
                  const reqLt = (req.leave_type || "").toLowerCase();
                  const polLt = pol.leave_type.toLowerCase();
                  return reqLt === polLt || reqLt.startsWith(polLt + " (");
                })
                .reduce((sum: number, req: any) => sum + (Number(req.total_days) || 0), 0);

              // Calculate pending days (including LOP portion)
              const pendingDays = myRequests
                .filter((req: any) => {
                  if (req.status !== "Pending" || req.request_type !== "Leave") return false;
                  const reqLt = (req.leave_type || "").toLowerCase();
                  const polLt = pol.leave_type.toLowerCase();
                  return reqLt === polLt || reqLt.startsWith(polLt + " (");
                })
                .reduce((sum: number, req: any) => sum + (Number(req.total_days) || 0), 0);

              // True allocated limit for this employee (handles pro-rated starting balances)
              const allocatedLimit = available + approvedPaidDays;

              const used = approvedAllDays + pendingDays;
              const lopForPol = Math.max(0, used - allocatedLimit);
              const remainingAvailable = Math.max(0, allocatedLimit - used);

              let icon = CalendarIcon;
              let iconWrap = "bg-blue-50";
              let iconColor = "text-blue-600";
              let note = "Annual leaves";

              if (pol.leave_type.toLowerCase() === "sick leave") {
                icon = ShieldCheckIcon;
                iconWrap = "bg-emerald-50";
                iconColor = "text-emerald-600";
                note = "For medical recovery";
              } else if (pol.leave_type.toLowerCase() === "casual leave") {
                icon = ClockIcon;
                iconWrap = "bg-amber-50";
                iconColor = "text-amber-600";
                note = "For personal work";
              } else if (["privilege leave", "earned leave"].includes(pol.leave_type.toLowerCase())) {
                icon = CalendarIcon;
                iconWrap = "bg-blue-50";
                iconColor = "text-blue-600";
                note = "Accrued vacation leaves";
              }

              return {
                label: pol.leave_type,
                value: displayAvailable,
                total: allocatedLimit, // Use allocatedLimit instead of yearly_limit to reflect pro-rated
                used,
                lopForPol,
                icon,
                iconWrap,
                iconColor,
                note
              };
            });

            const totalAvailable = dynamicCards.reduce((sum, c) => sum + c.value, 0);
            const totalLimit = dynamicCards.reduce((sum, c) => sum + c.total, 0);
            const totalUsed = dynamicCards.reduce((sum, c) => sum + c.used, 0);
            const nativeLopDays = myRequests
              .filter((req: any) => {
                if (req.request_type !== "Leave") return false;
                if (req.status === "Rejected" || req.status === "Cancelled") return false;
                const reqLt = (req.leave_type || "").toLowerCase();
                return reqLt === "loss of pay" || reqLt === "lop";
              })
              .reduce((sum: number, req: any) => sum + (Number(req.total_days) || 0), 0);

            const totalLop = dynamicCards.reduce((sum, c) => sum + c.lopForPol, 0) + nativeLopDays;

            const allCards = [
              ...dynamicCards,
              {
                label: "Total Balance",
                value: totalAvailable,
                total: totalLimit,
                used: totalUsed,
                icon: DocumentTextIcon,
                iconWrap: "bg-slate-100",
                iconColor: "text-slate-600",
                note: "Cumulative leave count"
              },
              {
                label: "Loss of Pay (LOP)",
                value: 0,
                total: 0,
                used: totalLop,
                icon: UserMinusIcon,
                iconWrap: "bg-red-50",
                iconColor: "text-red-600",
                note: "Excess leave taken",
                isLopCard: true
              }
            ];

            return allCards.map((item) => {
              const Icon = item.icon;
              return (
                <Card
                  key={item.label}
                  className="rounded-xl border border-neutral-200 bg-white p-3.5 shadow-sm hover:shadow transition-all duration-200 flex items-center justify-between"
                  style={{ minHeight: "84px" }}
                >
                  {/* Left Side: Stats info */}
                  <div className="flex flex-col justify-between h-full">
                    <div>
                      <h4 className="text-[10px] font-bold text-slate-400 tracking-wider uppercase leading-none">
                        {item.label}
                      </h4>
                      <div className="flex items-baseline gap-1 mt-1">
                        <span className={`text-xl font-extrabold tracking-tight ${(item as any).isLopCard ? "text-red-650" : "text-slate-800"}`}>
                          {(item as any).isLopCard ? item.used : item.value}
                        </span>
                        <span className="text-[10px] font-semibold text-slate-400">
                          {(item as any).isLopCard ? (item.used === 1 ? "day" : "days") : "days available"}
                        </span>
                      </div>
                      {!(item as any).isLopCard && (
                        <div className="text-[10px] text-slate-400 font-semibold mt-1">
                          Availed: {item.used} {item.used === 1 ? "day" : "days"}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right Side: Compact Icon */}
                  <div className={`flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-lg ${item.iconWrap}`}>
                    <Icon className={`h-4.5 w-4.5 ${item.iconColor}`} />
                  </div>
                </Card>
              );
            });
          })()}
        </motion.div>
      )}

      {mode === "permission" && (
        <motion.div
          variants={itemVariants}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6"
        >
          {/* Card 1: Monthly Limit */}
          <Card className="rounded-xl border border-neutral-200 bg-white p-3.5 shadow-sm hover:shadow transition-all duration-200 flex items-center justify-between" style={{ minHeight: "84px" }}>
            <div className="flex flex-col justify-between h-full">
              <h4 className="text-[10px] font-bold text-slate-400 tracking-wider uppercase leading-none">Monthly Limit</h4>
              <div className="flex items-baseline gap-1 mt-1">
                <span className="text-xl font-extrabold text-slate-850">{permissionBalanceInfo.limitStr}</span>
              </div>
            </div>
            <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
              <ClockIcon className="h-4.5 w-4.5" />
            </div>
          </Card>

          {/* Card 2: Approved Permission */}
          <Card className="rounded-xl border border-neutral-200 bg-white p-3.5 shadow-sm hover:shadow transition-all duration-200 flex items-center justify-between" style={{ minHeight: "84px" }}>
            <div className="flex flex-col justify-between h-full">
              <h4 className="text-[10px] font-bold text-slate-400 tracking-wider uppercase leading-none">Approved</h4>
              <div className="flex items-baseline gap-1 mt-1">
                <span className="text-xl font-extrabold text-emerald-700">{permissionBalanceInfo.approvedStr}</span>
              </div>
            </div>
            <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
              <ShieldCheckIcon className="h-4.5 w-4.5" />
            </div>
          </Card>

          {/* Card 3: Pending Approval */}
          <Card className="rounded-xl border border-neutral-200 bg-white p-3.5 shadow-sm hover:shadow transition-all duration-200 flex items-center justify-between" style={{ minHeight: "84px" }}>
            <div className="flex flex-col justify-between h-full">
              <h4 className="text-[10px] font-bold text-slate-400 tracking-wider uppercase leading-none">Pending Approval</h4>
              <div className="flex items-baseline gap-1 mt-1">
                <span className="text-xl font-extrabold text-amber-600">{permissionBalanceInfo.pendingStr}</span>
              </div>
            </div>
            <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
              <ClockIcon className="h-4.5 w-4.5" />
            </div>
          </Card>

          {/* Card 4: Remaining Balance */}
          <Card className="rounded-xl border border-neutral-200 bg-white p-3.5 shadow-sm hover:shadow transition-all duration-200 flex items-center justify-between" style={{ minHeight: "84px" }}>
            <div className="flex flex-col justify-between h-full">
              <h4 className="text-[10px] font-bold text-slate-400 tracking-wider uppercase leading-none">Remaining Balance</h4>
              <div className="flex items-baseline gap-1 mt-1">
                <span className="text-xl font-extrabold text-violet-700">{permissionBalanceInfo.remainingStr}</span>
              </div>
            </div>
            <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-700">
              <ClockIcon className="h-4.5 w-4.5" />
            </div>
          </Card>
        </motion.div>
      )}

      {/* Removed Navigation Tabs (My Requests / Approval Requests) */}
      <>
        {/* Active Leave Request Timeline Widget */}
        {activeRequests.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-8"
          >
            <Card className="border border-warning-200 bg-gradient-to-r from-warning-50/20 to-neutral-50/30 rounded-2xl shadow-sm p-6">
              <div className="flex justify-between items-start mb-5 pb-3 border-b border-neutral-200/80">
                <div className="flex items-center gap-3">
                  <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-warning-100 relative">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-warning-400 opacity-75" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-warning-500" />
                  </span>
                  <h3 className="text-md font-bold text-neutral-850">
                    Active Leave Request Tracking ({activeRequests.length})
                  </h3>
                </div>
                <span className="text-xs font-semibold text-neutral-400 bg-neutral-100 px-3 py-1 rounded-full border border-neutral-200">
                  Live Updates
                </span>
              </div>

              <div className="space-y-6 divide-y divide-neutral-200/60">
                {activeRequests.map((leave: any, idx) => {
                  const isPermission = leave.request_type === "Permission";
                  const isExpanded = activeRequestDetails === leave.id;
                  return (
                    <div key={leave.id} className={`${idx > 0 ? "pt-5" : ""}`}>
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                        <div className="flex items-start gap-4">
                          <div className="bg-primary-50 text-primary-600 p-2 rounded-xl mt-0.5 border border-primary-100">
                            <CalendarIcon className="w-5 h-5" />
                          </div>
                          <div>
                            <p className="text-sm font-bold text-neutral-800">
                              {isPermission ? "Permission Request" : `${leave.leave_type} (${leave.leave_duration || 'Full Day'})`}
                            </p>
                            <p className="text-xs text-neutral-500 font-medium mt-0.5 flex items-center gap-1.5">
                              <ClockIcon className="w-3.5 h-3.5 text-neutral-400" />
                              {isPermission
                                ? `${formatDateStr(leave.permission_date)} @ ${leave.from_time} - ${leave.to_time}`
                                : `${formatDateStr(leave.from_date)} to ${formatDateStr(leave.to_date)} (${leave.total_days} days)`
                              }
                            </p>
                          </div>
                        </div>

                        {/* Steps Horizontal Indicator */}
                        <div className="flex-1 max-w-xl mx-4 my-2 md:my-0">
                          <div className="flex items-center justify-between relative">
                            {/* Connector line */}
                            <div className="absolute top-1/2 left-0 right-0 h-0.5 bg-neutral-200 -translate-y-1/2 z-0" />
                            <div className="absolute top-1/2 left-0 w-1/2 h-0.5 bg-gradient-to-r from-success-500 to-warning-400 -translate-y-1/2 z-0" />

                            {[
                              { title: "Applied", desc: "Submitted successfully", completed: true, active: false },
                              { title: "Manager Review", desc: `Pending with ${leave.reporting_manager || "Manager"}`, completed: false, active: true },
                              { title: "Final Status", desc: "Awaiting approval", completed: false, active: false }
                            ].map((step, i) => (
                              <div key={step.title} className="flex flex-col items-center relative z-10">
                                <div className={`w-7 h-7 rounded-full flex items-center justify-center border-2 text-xs font-bold transition-all shadow-sm ${step.completed
                                  ? "bg-success-500 border-success-500 text-white"
                                  : step.active
                                    ? "bg-white border-warning-500 text-warning-700 ring-4 ring-warning-100"
                                    : "bg-white border-neutral-300 text-neutral-400"
                                  }`}>
                                  {step.completed ? <CheckIcon className="w-3.5 h-3.5" /> : (i + 1)}
                                </div>
                                <span className="text-[10px] font-bold mt-1.5 text-neutral-700 bg-white px-1.5">{step.title}</span>
                              </div>
                            ))}
                          </div>
                        </div>

                        {/* Quick details toggle */}
                        <div className="flex items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setActiveRequestDetails(isExpanded ? null : leave.id)}
                            className="text-xs font-semibold text-neutral-600 border border-neutral-300 px-3 py-1.5 rounded-lg flex items-center gap-1"
                          >
                            {isExpanded ? "Hide Details" : "View Details"}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => setCancelLeaveId(leave.id)}
                            className="bg-danger-50 text-danger-700 hover:bg-danger-100 border border-danger-200 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1"
                          >
                            <XMarkIcon className="w-3.5 h-3.5" />
                            Cancel
                          </Button>
                        </div>
                      </div>

                      {/* Collapsible details drawer */}
                      <AnimatePresence>
                        {isExpanded && (
                          <motion.div
                            initial={{ opacity: 0, height: 0 }}
                            animate={{ opacity: 1, height: "auto" }}
                            exit={{ opacity: 0, height: 0 }}
                            className="overflow-hidden mt-4 pl-12 pr-6"
                          >
                            <div className="bg-neutral-50 border border-neutral-200 rounded-xl p-4 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                              <div>
                                <p className="text-neutral-400 font-bold uppercase tracking-wider mb-1">Reason for request</p>
                                <p className="text-neutral-800 font-semibold">{leave.reason || "No reason specified."}</p>
                              </div>
                              <div className="space-y-2">
                                <div className="flex justify-between py-1 border-b border-neutral-200">
                                  <span className="text-neutral-500 font-medium">Reporting Manager:</span>
                                  <span className="text-neutral-800 font-bold">{leave.reporting_manager || "-"}</span>
                                </div>
                                {leave.handover_to && (
                                  <div className="flex justify-between py-1 border-b border-neutral-200">
                                    <span className="text-neutral-500 font-medium">Work Handover:</span>
                                    <span className="text-neutral-800 font-bold">{leave.handover_to}</span>
                                  </div>
                                )}
                              </div>
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                })}
              </div>
            </Card>
          </motion.div>
        )}

        {/* ── Leave & Holiday Timeline Section (75% / 25% Split) ── */}
        {/* ── Tabbed Leave Timeline & Company Holidays Section ── */}
        <div className="bg-white border border-neutral-200 shadow-sm rounded-xl overflow-hidden mb-6">
          {/* Header & Segmented Tabs */}
          <div className="bg-white p-5 border-b border-neutral-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <div className={`p-2 rounded-xl ${timelineTab === "holidays" ? "bg-amber-500/10 text-amber-500" : "bg-primary-500/10 text-primary-500"}`}>
                <CalendarIcon className="w-5 h-5" />
              </div>
              <h3 className="text-[18px] font-bold text-neutral-850">
                {timelineTab === "holidays"
                  ? "Company Holidays"
                  : mode === "leave" ? "Leave Timeline" : mode === "permission" ? "Permission Timeline" : "Leave Timeline"}
              </h3>
            </div>

            <div className="flex bg-neutral-100 p-1 rounded-xl border border-neutral-200">
              <button
                onClick={() => setTimelineTab("timeline")}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-all ${timelineTab === "timeline"
                  ? "bg-white text-primary-700 shadow-sm"
                  : "text-neutral-600 hover:text-neutral-800"
                  }`}
              >
                📅 {mode === "leave" ? "Leave Timeline" : mode === "permission" ? "Permission Timeline" : "Leave & Holiday Timeline"} ({upcomingLeaves.length + leaveHistoryRequests.length})
              </button>
              <button
                onClick={() => setTimelineTab("holidays")}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-all ${timelineTab === "holidays"
                  ? "bg-white text-primary-700 shadow-sm"
                  : "text-neutral-600 hover:text-neutral-800"
                  }`}
              >
                🎉 Company Holidays ({allYearHolidays.length})
              </button>
            </div>
          </div>

          {timelineTab === "timeline" ? (
            <div className="p-6 bg-white space-y-8">
              {/* Planned Leaves & Permissions (Planned) */}
              <div>
                <div className="flex items-center justify-between mb-4">
                  <h4 className="text-[15px] font-bold text-neutral-900 flex items-center gap-2">
                    <span>📅</span> {mode === "leave" ? "Upcoming Leave Requests" : mode === "permission" ? "Upcoming Permission Requests" : "Planned Leaves & Permissions (Upcoming)"}
                  </h4>
                  <span className="text-[12px] font-semibold text-neutral-500 bg-neutral-100 px-2 py-0.5 rounded">
                    {upcomingLeaves.length} Planned
                  </span>
                </div>

                <div className="border border-neutral-200 rounded-xl overflow-hidden bg-white shadow-sm max-h-[250px] overflow-y-auto custom-scrollbar">
                  <table className="w-full border-collapse text-left">
                    <thead>
                      <tr className="bg-neutral-50 border-b border-neutral-200 text-[10px] font-semibold text-neutral-500 uppercase tracking-wider">
                        <th className="p-3">Type</th>
                        <th className="p-3">Date / Time Slot</th>
                        <th className="p-3">Duration</th>
                        <th className="p-3">Applied On</th>
                        <th className="p-3">Actioned On</th>
                        <th className="p-3">Reason</th>
                        <th className="p-3 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-200/80 text-xs text-neutral-700">
                      {upcomingLeaves.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-6 text-center text-neutral-400 font-medium bg-neutral-50/10 italic">
                            {mode === "leave" ? "No upcoming planned leaves found." : mode === "permission" ? "No upcoming planned permissions found." : "No upcoming planned leaves or permissions found."}
                          </td>
                        </tr>
                      ) : (
                        upcomingLeaves.map((req: any) => {
                          const isPermission = req.request_type === "Permission";
                          const dateStr = isPermission
                            ? `${formatDateStr(req.permission_date)} @ ${req.from_time} - ${req.to_time}`
                            : `${formatDateStr(req.from_date)} to ${formatDateStr(req.to_date)}`;

                          const formatDateTime = (isoString: string | null | undefined) => {
                            if (!isoString) return "—";
                            try {
                              const isMidnight = isoString.includes("T00:00:00");
                              const d = new Date(isoString);
                              if (isNaN(d.getTime())) return "—";
                              if (isMidnight) {
                                return d.toLocaleDateString("en-IN", {
                                  day: "2-digit",
                                  month: "short",
                                  year: "numeric"
                                });
                              }
                              return d.toLocaleString("en-IN", {
                                day: "2-digit",
                                month: "short",
                                year: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                                hour12: true
                              });
                            } catch (e) {
                              return "—";
                            }
                          };

                          const getActionedAtText = (r: any) => {
                            if (r.status === "Approved") return formatDateTime(r.approved_at);
                            if (r.status === "Rejected") return formatDateTime(r.rejected_at);
                            if (r.status === "Cancelled") return formatDateTime(r.cancelled_at);
                            return "Pending";
                          };

                          return (
                            <tr key={req.id} className="hover:bg-neutral-50/40 transition-colors">
                              <td className="p-3 font-semibold text-neutral-800">
                                {isPermission ? "Hourly Permission" : req.leave_type}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">{dateStr}</td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {isPermission ? "Hourly" : `${req.total_days} ${req.total_days === 1 ? "Day" : "Days"}`}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {formatDateTime(req.created_at)}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {getActionedAtText(req)}
                              </td>
                              <td className="p-3 text-neutral-500 max-w-[200px] truncate" title={req.reason}>
                                {req.reason || "—"}
                              </td>
                              <td className="p-3 text-center">
                                <span className={`inline-flex px-2 py-0.5 rounded text-[10px] font-bold border ${req.status === "Approved" ? "bg-green-50 text-green-700 border-green-200" : "bg-amber-50 text-amber-700 border-amber-200"}`}>
                                  {req.status}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Employee Leave & Permission History (Past & Today) */}
              <div>
                <div className="flex items-center justify-between mb-4">
                  <h4 className="text-[15px] font-bold text-neutral-900 flex items-center gap-2">
                    <span>📋</span> {mode === "leave" ? "Employee Leave History" : mode === "permission" ? "Employee Permission History" : "Employee Leave & Permission History (Past & Today)"}
                  </h4>
                  <span className="text-[12px] font-semibold text-neutral-500 bg-neutral-100 px-2 py-0.5 rounded">
                    {leaveHistoryRequests.length} Record{leaveHistoryRequests.length === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="border border-neutral-200 rounded-xl overflow-hidden bg-white shadow-sm max-h-[350px] overflow-y-auto custom-scrollbar">
                  <table className="w-full border-collapse text-left">
                    <thead>
                      <tr className="bg-neutral-50 border-b border-neutral-200 text-[10px] font-semibold text-neutral-500 uppercase tracking-wider">
                        <th className="p-3">Type</th>
                        <th className="p-3">Date / Time Slot</th>
                        <th className="p-3">Duration</th>
                        <th className="p-3">Applied On</th>
                        <th className="p-3">Actioned On</th>
                        <th className="p-3">Reason</th>
                        <th className="p-3 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-200/80 text-xs text-neutral-700">
                      {leaveHistoryRequests.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-neutral-400 font-medium bg-neutral-50/10">
                            {mode === "leave" ? "No leave history found." : mode === "permission" ? "No permission history found." : "No leave or permission history found."}
                          </td>
                        </tr>
                      ) : (
                        leaveHistoryRequests.map((req: any) => {
                          const isPermission = req.request_type === "Permission";
                          const dateStr = isPermission
                            ? `${formatDateStr(req.permission_date)} @ ${req.from_time} - ${req.to_time}`
                            : `${formatDateStr(req.from_date)} to ${formatDateStr(req.to_date)}`;

                          const resolved = getResolvedStatus(req);

                          let calculatedBadgeColor = "bg-amber-50 text-amber-700 border-amber-200";
                          if (resolved === "In Progress") calculatedBadgeColor = "bg-sky-50 text-sky-700 border-sky-200";
                          else if (resolved === "Approved" || resolved === "Completed") calculatedBadgeColor = "bg-green-50 text-green-700 border-green-200";
                          else if (resolved === "Rejected") calculatedBadgeColor = "bg-red-50 text-red-700 border-red-200";
                          else if (resolved === "Out of Date") calculatedBadgeColor = "bg-neutral-50 text-neutral-500 border-neutral-200";
                          else if (resolved === "Cancelled") calculatedBadgeColor = "bg-gray-100 text-gray-600 border-gray-200";

                          const formatDateTime = (isoString: string | null | undefined) => {
                            if (!isoString) return "—";
                            try {
                              const isMidnight = isoString.includes("T00:00:00");
                              const d = new Date(isoString);
                              if (isNaN(d.getTime())) return "—";
                              if (isMidnight) {
                                return d.toLocaleDateString("en-IN", {
                                  day: "2-digit",
                                  month: "short",
                                  year: "numeric"
                                });
                              }
                              return d.toLocaleString("en-IN", {
                                day: "2-digit",
                                month: "short",
                                year: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                                hour12: true
                              });
                            } catch (e) {
                              return "—";
                            }
                          };

                          const getActionedAtText = (r: any) => {
                            if (r.status === "Approved") return formatDateTime(r.approved_at);
                            if (r.status === "Rejected") return formatDateTime(r.rejected_at);
                            if (r.status === "Cancelled") return formatDateTime(r.cancelled_at);
                            return "Pending";
                          };

                          return (
                            <tr key={req.id} className="hover:bg-neutral-50/40 transition-colors">
                              <td className="p-3 font-semibold text-neutral-800">
                                {isPermission ? "Hourly Permission" : req.leave_type}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {dateStr}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {isPermission
                                  ? "Hourly"
                                  : `${req.total_days} ${req.total_days === 1 ? "Day" : "Days"}`}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {formatDateTime(req.created_at)}
                              </td>
                              <td className="p-3 text-neutral-600 font-medium">
                                {getActionedAtText(req)}
                              </td>
                              <td className="p-3 text-neutral-500 max-w-[200px] truncate" title={req.reason}>
                                {req.reason || "—"}
                              </td>
                              <td className="p-3 text-center">
                                <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold border ${calculatedBadgeColor}`}>
                                  {resolved}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="p-6 bg-white">
              {allYearHolidays.length === 0 ? (
                <p className="text-sm text-neutral-500 text-center py-8 italic">No published holidays available.</p>
              ) : (
                <div className="border border-neutral-200 rounded-xl overflow-hidden bg-white shadow-sm max-h-[500px] overflow-y-auto custom-scrollbar">
                  <table className="w-full border-collapse text-left">
                    <thead>
                      <tr className="bg-neutral-50 border-b border-neutral-200 text-[10px] font-semibold text-neutral-500 uppercase tracking-wider">
                        <th className="p-3">Holiday Name</th>
                        <th className="p-3">Date</th>
                        <th className="p-3">Day</th>
                        <th className="p-3">Type</th>
                        <th className="p-3 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-200/80 text-xs text-neutral-700">
                      {allYearHolidays.map((hol: any) => {
                        const isUpcoming = hol.date >= todayStr;
                        const dateObj = new Date(hol.date);
                        const dayName = WEEKDAYS[dateObj.getDay()] || "—";

                        return (
                          <tr key={hol.id} className={`hover:bg-neutral-50/40 transition-colors ${!isUpcoming ? "opacity-60" : ""}`}>
                            <td className="p-3 font-semibold text-neutral-800">{hol.name}</td>
                            <td className="p-3 text-neutral-600 font-medium">{hol.date}</td>
                            <td className="p-3 text-neutral-500 font-medium">{dayName}</td>
                            <td className="p-3 text-neutral-500 font-medium">{hol.holiday_type || "Holiday"}</td>
                            <td className="p-3 text-center">
                              <span className={`inline-flex px-2 py-0.5 rounded text-[10px] font-bold border ${isUpcoming ? "bg-blue-50 text-blue-700 border-blue-150" : "bg-neutral-100 text-neutral-600 border-neutral-200"}`}>
                                {isUpcoming ? "Upcoming" : "Passed"}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

      </>

      {/* Leave Form Modal */}
      <Modal
        isOpen={showLeaveForm}
        onClose={() => setShowLeaveForm(false)}
        size="xl"
        title={editingLeave ? (mode === "permission" ? "Edit Permission Request" : "Edit Leave Request") : (mode === "permission" ? "Apply Permission" : "Apply Leave")}
      >
        <form onSubmit={handleSubmit} className="grid grid-cols-1 lg:grid-cols-4 gap-8">
          {/* Main Form Fields */}
          <div className="lg:col-span-3 space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {/* Request Type */}
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Request Type <span className="text-danger-500">*</span></label>
                {mode !== "all" ? (
                  <input
                    type="text"
                    value={leaveForm.requestType === "Leave" ? "Leave" : "Permission"}
                    readOnly
                    className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-neutral-100 text-sm text-neutral-500 font-semibold cursor-not-allowed select-none"
                  />
                ) : (
                  <select
                    value={leaveForm.requestType}
                    onChange={(e) =>
                      setLeaveForm((prev) => ({
                        ...prev,
                        requestType: e.target.value as "Leave" | "Permission",
                        reason: "",
                        leaveType: e.target.value === "Permission" ? "" : prev.leaveType,
                        leaveDuration: e.target.value === "Permission" ? "Full Day" : prev.leaveDuration,
                        fromDate: e.target.value === "Permission" ? "" : prev.fromDate,
                        toDate: e.target.value === "Permission" ? "" : prev.toDate,
                        totalDays: e.target.value === "Permission" ? 0 : prev.totalDays,
                        permissionDate: e.target.value === "Leave" ? "" : prev.permissionDate,
                        fromTime: e.target.value === "Leave" ? "" : prev.fromTime,
                        toTime: e.target.value === "Leave" ? "" : prev.toTime,
                      }))
                    }
                    className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-white text-sm text-neutral-600 placeholder-neutral-400 focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-100 transition-all cursor-pointer font-medium"
                  >
                    <option value="Leave">Leave Request</option>
                    <option value="Permission">Hourly Permission</option>
                  </select>
                )}
              </div>

              {/* Leave Type */}
              {leaveForm.requestType === "Leave" && (
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Leave Type <span className="text-danger-500">*</span></label>
                  <select
                    required
                    value={leaveForm.leaveType}
                    onChange={(e) => setLeaveForm({ ...leaveForm, leaveType: e.target.value })}
                    className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-white text-sm text-neutral-600 placeholder-neutral-400 focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-100 transition-all cursor-pointer font-medium"
                  >
                    <option value="">Select Leave Type</option>
                    {activeLeavePolicies.map(pol => {
                      const avail = getAvailableBalance(pol.leave_type, pol.yearly_limit);
                      if (avail > 0) {
                        return (
                          <option key={pol.id} value={pol.leave_type}>{pol.leave_type}</option>
                        );
                      }
                      return null;
                    })}
                    <option value="Loss of Pay">Loss of Pay (LOP)</option>
                  </select>
                </div>
              )}
            </div>

            {/* Leave Duration */}
            {leaveForm.requestType === "Leave" && (
              <div className="bg-neutral-50/50 p-4 border border-neutral-200 rounded-xl">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Leave Duration</label>
                <div className="flex gap-4">
                  {["Full Day", "First Half", "Second Half"].map((dur) => (
                    <label key={dur} className="flex items-center gap-2 cursor-pointer font-semibold text-sm text-neutral-700">
                      <input
                        type="radio"
                        name="leaveDuration"
                        value={dur}
                        checked={leaveForm.leaveDuration === dur}
                        onChange={(e) => {
                          const newDur = e.target.value;
                          setLeaveForm(prev => ({
                            ...prev,
                            leaveDuration: newDur,
                            toDate: newDur !== "Full Day" ? prev.fromDate : prev.toDate
                          }));
                        }}
                        className="w-4 h-4 text-primary-600 focus:ring-primary-100 cursor-pointer"
                      />
                      {dur}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {/* Leave Request Date Range Picker */}
            {leaveForm.requestType === "Leave" && (
              leaveForm.leaveDuration === "Full Day" ? (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">From Date <span className="text-danger-500">*</span></label>
                    <DatePicker
                      required
                      value={leaveForm.fromDate}
                      onChange={(val) => setLeaveForm({ ...leaveForm, fromDate: val })}
                      disablePast={true}
                      disableWeekends={true}
                      disabled={!leaveForm.leaveType}
                      disabledDates={allYearHolidays.map((h: any) => h.date)}
                      workingDayOverrides={workingDayOverrides}
                      bookedDates={myAppliedLeaveDates}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">To Date <span className="text-danger-500">*</span></label>
                    <DatePicker
                      required
                      value={leaveForm.toDate}
                      onChange={(val) => setLeaveForm({ ...leaveForm, toDate: val })}
                      disablePast={true}
                      disableWeekends={true}
                      minDate={leaveForm.fromDate}
                      disabled={!leaveForm.leaveType}
                      disabledDates={allYearHolidays.map((h: any) => h.date)}
                      workingDayOverrides={workingDayOverrides}
                      bookedDates={myAppliedLeaveDates}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Total Estimated Days</label>
                    <input
                      readOnly
                      value={leaveForm.totalDays || 0}
                      className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-neutral-100 text-sm text-neutral-500 font-semibold text-center select-none"
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Date <span className="text-danger-500">*</span></label>
                    <DatePicker
                      required
                      value={leaveForm.fromDate}
                      onChange={(val) => setLeaveForm({ ...leaveForm, fromDate: val, toDate: val })}
                      disablePast={true}
                      disableWeekends={true}
                      disabled={!leaveForm.leaveType}
                      disabledDates={allYearHolidays.map((h: any) => h.date)}
                      workingDayOverrides={workingDayOverrides}
                      bookedDates={myAppliedLeaveDates}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Total Estimated Days</label>
                    <input
                      readOnly
                      value={0.5}
                      className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-neutral-100 text-sm text-neutral-500 font-semibold text-center select-none"
                    />
                  </div>
                </div>
              )
            )}

            {/* Hourly Permission Date/Time Picker */}
            {leaveForm.requestType === "Permission" && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6 bg-neutral-50/50 p-5 border border-neutral-200 rounded-xl">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Permission Date <span className="text-danger-500">*</span></label>
                  <DatePicker
                    required
                    value={leaveForm.permissionDate}
                    onChange={(val) => setLeaveForm({ ...leaveForm, permissionDate: val })}
                    disablePast={true}
                    disableWeekends={true}
                    disabledDates={allYearHolidays.map((h: any) => h.date)}
                    workingDayOverrides={workingDayOverrides}
                    bookedDates={myAppliedLeaveDates}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">From Time <span className="text-danger-500">*</span></label>
                  <TimePicker
                    required
                    value={leaveForm.fromTime}
                    onChange={(val) => setLeaveForm({ ...leaveForm, fromTime: val })}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">To Time <span className="text-danger-500">*</span></label>
                  <TimePicker
                    required
                    value={leaveForm.toTime}
                    onChange={(val) => setLeaveForm({ ...leaveForm, toTime: val })}
                  />
                </div>
              </div>
            )}

            {/* Reporting Manager and Handover fields */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Reporting Manager</label>
                <input
                  type="text"
                  value={currentEmployee?.reporting_manager || "Admin"}
                  readOnly
                  className="w-full px-4 py-2.5 border border-neutral-200 rounded-xl bg-neutral-100 text-sm text-neutral-500 font-medium"
                />
              </div>
              {/* 
              {leaveForm.requestType === "Leave" && (
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Work Handover Partner</label>
                  <select
                    value={leaveForm.handoverTo}
                    onChange={(e) => setLeaveForm({ ...leaveForm, handoverTo: e.target.value })}
                    className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-white text-sm text-neutral-600 placeholder-neutral-400 focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-100 transition-all cursor-pointer font-medium"
                  >
                    <option value="">Select Employee</option>
                    {employees ? [...employees].sort((a, b) => {
                      const nameA = `${a.first_name || ""} ${a.last_name || ""}`.trim().toLowerCase();
                      const nameB = `${b.first_name || ""} ${b.last_name || ""}`.trim().toLowerCase();
                      return nameA.localeCompare(nameB);
                    }).map((emp) => (
                      <option key={emp.id} value={`${emp.first_name || ""} ${emp.last_name || ""}`.trim()}>
                        {`${emp.first_name || ""} ${emp.last_name || ""}`.trim()}
                      </option>
                    )) : null}
                  </select>
                </div>
              )} */}
            </div>

            {/* Reason selection */}
            <div>
              <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Reason for Application <span className="text-danger-500">*</span></label>
              <select
                required
                value={leaveForm.reason === "Others" || (leaveForm.reason && ![
                  ...(leaveForm.requestType === "Permission" ? permissionReasons : (leaveReasons[leaveForm.leaveType] || genericLeaveReasons))
                ].includes(leaveForm.reason)) ? "Others" : leaveForm.reason}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === "Others") {
                    setLeaveForm({ ...leaveForm, reason: "Others" });
                  } else {
                    setLeaveForm({ ...leaveForm, reason: val });
                  }
                }}
                className="w-full border border-neutral-200 rounded-xl px-4 py-2.5 bg-white text-sm text-neutral-600 placeholder-neutral-400 focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-100 transition-all cursor-pointer font-medium"
              >
                <option value="">Select Reason</option>
                {leaveForm.requestType === "Permission" ? (
                  permissionReasons.map((reason) => (
                    <option key={reason} value={reason}>{reason}</option>
                  ))
                ) : leaveForm.leaveType ? (
                  (leaveReasons[leaveForm.leaveType] || genericLeaveReasons).map((reason: string) => (
                    <option key={reason} value={reason}>{reason}</option>
                  ))
                ) : (
                  <option value="" disabled>Select leave type first</option>
                )}
              </select>

              {/* Custom reason text input shown when Others is selected */}
              {(leaveForm.reason === "Others" || (
                leaveForm.reason &&
                ![
                  ...(leaveForm.requestType === "Permission" ? permissionReasons : (leaveReasons[leaveForm.leaveType] || genericLeaveReasons)),
                  ""
                ].includes(leaveForm.reason)
              )) && (
                  <div className="mt-3">
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-400 mb-1.5">
                      Please specify your reason <span className="text-danger-500">*</span>
                    </label>
                    <textarea
                      required
                      rows={2}
                      autoFocus
                      placeholder="Type your reason here…"
                      value={leaveForm.reason === "Others" ? "" : leaveForm.reason}
                      onChange={(e) => setLeaveForm({ ...leaveForm, reason: e.target.value || "Others" })}
                      className="w-full border border-primary-300 rounded-xl px-4 py-2.5 bg-white text-sm text-neutral-700 placeholder-neutral-400 focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-100 transition-all resize-none font-medium"
                    />
                  </div>
                )}
            </div>

            {/* Document Upload */}
            <div>
              <label className="block text-[11px] font-bold uppercase tracking-wider text-neutral-500 mb-2">Supportive Document / Attachment</label>
              <div className="border-2 border-dashed border-neutral-200 rounded-2xl p-5 flex flex-col items-center justify-center bg-neutral-50/50 hover:bg-neutral-50 hover:border-primary-400 transition-colors cursor-pointer group">
                <input type="file" className="hidden" id="leave-file-input" />
                <label htmlFor="leave-file-input" className="cursor-pointer flex flex-col items-center">
                  <DocumentArrowUpIcon className="w-10 h-10 text-neutral-400 group-hover:text-primary-600 transition-colors mb-2" />
                  <span className="text-sm font-bold text-neutral-750">Click to upload files</span>
                  <span className="text-xs text-neutral-400 mt-1">Supports PDF, JPG, PNG up to 5MB</span>
                </label>
              </div>
            </div>

            {/* Form Action Buttons */}
            <div className="flex gap-3 pt-6 border-t border-neutral-200">
              <Button type="button" variant="outline" onClick={() => setShowLeaveForm(false)} className="rounded-xl px-5 py-2.5 text-sm font-semibold">
                Cancel
              </Button>
              <Button type="submit" className="bg-primary-600 hover:bg-primary-700 text-white font-semibold rounded-xl px-6 py-2.5 text-sm shadow-md hover:shadow-lg transition-all duration-200">
                {editingLeave ? "Update Request" : "Submit Request"}
              </Button>
            </div>
          </div>

          {/* Right Policy Side Panel */}
          <div className="space-y-6">
            {/* Live Leave Balance list */}
            {mode !== "permission" && (
              <div className="bg-primary-50 border border-primary-200 rounded-2xl p-5 shadow-sm">
                <h3 className="font-extrabold text-sm mb-4 text-primary-900 flex items-center gap-1.5">
                  <ShieldCheckIcon className="w-4 animate-bounce h-4 text-primary-700" />
                  Leave Balance Summary
                </h3>
                <div className="space-y-3.5 text-xs">
                  {(() => {
                    const validPolicies = activeLeavePolicies;
                    const totalAvailable = validPolicies.reduce((sum, pol) => sum + getAvailableBalance(pol.leave_type, pol.yearly_limit), 0);

                    const isLeaveRequest = leaveForm.requestType === "Leave";
                    const activeLeaveType = leaveForm.leaveType;
                    const requestedDays = isLeaveRequest && activeLeaveType ? (leaveForm.totalDays || 0) : 0;

                    let deductionFromTotal = 0;
                    let lopDays = 0;

                    if (requestedDays > 0 && activeLeaveType) {
                      const activePol = validPolicies.find(p => p.leave_type === activeLeaveType);
                      const rawAvail = activePol ? getAvailableBalance(activePol.leave_type, activePol.yearly_limit) : getAvailableBalance(activeLeaveType, 0);
                      const avail = rawAvail;

                      if (avail >= requestedDays) {
                        deductionFromTotal = requestedDays;
                      } else {
                        deductionFromTotal = Math.max(0, avail);
                        lopDays = requestedDays - avail;
                      }
                    }

                    const projectedTotal = totalAvailable - deductionFromTotal;

                    return (
                      <>
                        {validPolicies.map((pol) => {
                          const available = getAvailableBalance(pol.leave_type, pol.yearly_limit);
                          const isActive = activeLeaveType === pol.leave_type;

                          return (
                            <div key={pol.leave_type} className="flex justify-between items-start py-1.5 border-b border-primary-100/60 last:border-b-0">
                              <div>
                                <span className={`font-semibold ${isActive ? "text-primary-850 font-bold" : "text-neutral-600"}`}>
                                  {pol.leave_type}
                                </span>
                              </div>
                              <div className="flex flex-col items-end">
                                <span className={`font-extrabold ${isActive ? "text-primary-900" : "text-neutral-700"}`}>
                                  {available} days
                                </span>
                                {isActive && requestedDays > 0 && (
                                  <span className="text-amber-600 font-semibold text-[11px] mt-0.5 whitespace-nowrap">
                                    Availed {requestedDays} {requestedDays === 1 ? "day" : "days"}{" "}
                                    <span className="text-primary-700 ml-1">
                                      {Math.max(0, available - requestedDays)}
                                    </span>
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}

                        <div className="flex justify-between items-center pt-3 text-sm">
                          <span className="font-bold text-primary-900">Total Balance</span>
                          <div className="flex items-center gap-2 font-extrabold text-primary-800">
                            <span className={requestedDays > 0 ? "line-through opacity-50" : ""}>{Math.max(0, totalAvailable)} days</span>
                            {requestedDays > 0 && (
                              <div className="flex items-center gap-1.5">
                                <span className="text-primary-700">{Math.max(0, projectedTotal)} days</span>
                                {lopDays > 0 && (
                                  <span className="text-red-600 bg-red-50 px-1.5 py-0.5 rounded text-[11px]">
                                    Lop {lopDays}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>
            )}

            {/* Permission Balance Summary card */}
            {mode !== "leave" && (
              <div className="bg-violet-50 border border-violet-200 rounded-2xl p-5 shadow-sm">
                <h3 className="font-extrabold text-sm mb-1 text-violet-900 flex items-center gap-1.5">
                  <ClockIcon className="w-4 h-4 text-violet-700 animate-pulse" />
                  Permission Balance Summary
                </h3>
                <p className="text-[10px] text-violet-600 font-bold mb-4">
                  Cycle: {permissionBalanceInfo.cycleStr}
                </p>
                <div className="space-y-3 text-xs">
                  <div className="flex justify-between items-center py-1.5 border-b border-violet-100">
                    <span className="text-neutral-600 font-semibold">Monthly Limit</span>
                    <span className="font-extrabold text-violet-850 text-neutral-700">{permissionBalanceInfo.limitStr}</span>
                  </div>
                  <div className="flex justify-between items-center py-1.5 border-b border-violet-100">
                    <span className="text-neutral-600 font-semibold">Approved Permission</span>
                    <span className="font-extrabold text-violet-850 text-neutral-700">{permissionBalanceInfo.approvedStr}</span>
                  </div>
                  <div className="flex justify-between items-center pt-2.5 text-sm">
                    <span className="font-bold text-violet-950">Remaining Balance</span>
                    <span className="font-extrabold text-violet-900">
                      {permissionBalanceInfo.remainingStr}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Leave Policy description */}
            {mode !== "permission" && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 shadow-sm">
                <h4 className="font-extrabold text-sm mb-3 text-emerald-900 flex items-center gap-1.5">
                  <InformationCircleIcon className="w-4 h-4 text-emerald-700" />
                  Leave Information
                </h4>
                <ul className="text-[11px] text-neutral-600 space-y-3 font-semibold leading-relaxed">
                  <li className="flex items-start gap-2">
                    <span className="text-emerald-500 mt-0.5">•</span>
                    <span><strong>Privilege Leave:</strong> Planned leaves (vacation, trips) requiring prior scheduling.</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-emerald-500 mt-0.5">•</span>
                    <span><strong>Casual Leave:</strong> Personal work or unplanned immediate events.</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="text-emerald-500 mt-0.5">•</span>
                    <span><strong>Sick Leave:</strong> Auto-approved or manager-approved medical recoveries.</span>
                  </li>
                </ul>
              </div>
            )}

            {/* Permission Policy description */}
            {mode === "permission" && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 shadow-sm">
                <h4 className="font-extrabold text-sm mb-3 text-emerald-900 flex items-center gap-1.5">
                  <InformationCircleIcon className="w-4 h-4 text-emerald-700" />
                  Permission Info
                </h4>
                <p className="text-[11px] text-neutral-600 font-semibold leading-relaxed">
                  Permissions are hourly slots designed for short personal outings (emergency or doctor visits).
                  Up to 2 hours of permission is allowed per monthly cycle (25th to 24th).
                </p>
              </div>
            )}

            {/* Guidelines info */}
            {mode !== "permission" && (
              <div className="bg-warning-50 border border-warning-200 rounded-2xl p-5 shadow-sm">
                <h4 className="font-extrabold text-sm mb-3 text-warning-900 flex items-center gap-1.5">
                  <InformationCircleIcon className="w-4 h-4 text-warning-700" />
                  Quick Guidelines
                </h4>
                <ul className="text-[11px] text-neutral-600 space-y-2.5 font-semibold leading-relaxed">
                  <li>• Apply at least 2 days in advance for planned leaves.</li>
                  {/* <li>• Ensure work handover partner is selected.</li> */}
                  <li>• Keep emergency contact up to date.</li>
                </ul>
              </div>
            )}

            {/* Permission Guidelines info */}
            {mode === "permission" && (
              <div className="bg-warning-50 border border-warning-200 rounded-2xl p-5 shadow-sm">
                <h4 className="font-extrabold text-sm mb-3 text-warning-900 flex items-center gap-1.5">
                  <InformationCircleIcon className="w-4 h-4 text-warning-700" />
                  Quick Guidelines
                </h4>
                <ul className="text-[11px] text-neutral-600 space-y-2.5 font-semibold leading-relaxed">
                  <li>• Request must be submitted before stepping out.</li>
                  <li>• Get approval from your reporting manager.</li>
                  <li>• Limit permission to a maximum of 2 hours.</li>
                </ul>
              </div>
            )}
          </div>
        </form>
      </Modal>

      {/* Leave Balance Validation Modal */}
      <Modal
        isOpen={validationError !== null}
        onClose={() => setValidationError(null)}
        size="md"
        title={validationError?.title || ""}
      >
        <div className="p-6 text-center space-y-4">
          <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-2 border border-red-200">
            <XMarkIcon className="w-8 h-8 text-red-600 animate-pulse" />
          </div>
          <h3 className="text-lg font-bold text-neutral-800">
            {validationError?.title}
          </h3>
          <p className="text-sm text-neutral-500 font-semibold leading-relaxed">
            {validationError?.message}
          </p>
          <div className="pt-4 border-t border-neutral-100 flex justify-center gap-3">
            {validationError?.type === "confirm" ? (
              <>
                <Button
                  type="button"
                  onClick={() => setValidationError(null)}
                  className="bg-neutral-100 hover:bg-neutral-200 text-neutral-700 font-semibold rounded-xl px-6 py-2.5 text-sm transition-all duration-200"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={validationError.onConfirm}
                  className="bg-primary-600 hover:bg-primary-700 text-white font-semibold rounded-xl px-6 py-2.5 text-sm shadow-md transition-all duration-200"
                >
                  Confirm
                </Button>
              </>
            ) : (
              <Button
                type="button"
                onClick={() => setValidationError(null)}
                className="bg-danger-605 hover:bg-danger-700 text-white font-semibold rounded-xl px-6 py-2.5 text-sm shadow-md transition-all duration-200"
              >
                Okay, I understand
              </Button>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={cancelLeaveId !== null}
        title="Cancel Leave Request"
        message="Are you sure you want to cancel this leave request?"
        description="This action cannot be undone."
        variant="danger"
        confirmLabel="Yes, Cancel"
        cancelLabel="No, Keep It"
        onConfirm={() => {
          if (cancelLeaveId !== null) {
            onCancel(cancelLeaveId);
            setCancelLeaveId(null);
          }
        }}
        onCancel={() => setCancelLeaveId(null)}
      />
    </>
  );
};

export default LeaveTab;
