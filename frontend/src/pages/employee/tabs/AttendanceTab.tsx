import React, { useState, useEffect } from 'react';
import {
  CheckCircleIcon,
  UserMinusIcon,
  CalendarIcon,
  ListBulletIcon,
  ArrowPathIcon,
  CalendarDaysIcon,
  ClockIcon,
  ShieldCheckIcon,
  DocumentTextIcon,
  XMarkIcon,
  ArrowRightIcon,
  HomeIcon,
  SparklesIcon
} from '@heroicons/react/24/outline';
import { motion, AnimatePresence } from 'framer-motion';
import StatCard from '../components/StatCard';
import { formatDateStr } from "../../../utils/date";
import { isHalfDayPresent } from "../../../utils/attendance";
import { OvertimeODWCompensationModal, Eligible12HourDay } from "../modals/OvertimeODWCompensationModal";
import { API_URL } from "../../../config/api";
import { Attendance } from '../../../types/employee.types';
import { Card } from '../../../components/ui/Card';
import apiService from '../../../services/api';
import { BookLoader } from '../../../components/ui/Spinner';
import { toast } from 'react-hot-toast';

import { TimePicker } from '../../../components/ui/TimePicker';

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const FULL_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const convertTo12HourFormat = (time24: string) => {
  if (!time24) return "";
  const [hStr, mStr] = time24.split(":");
  const h = parseInt(hStr);
  const m = parseInt(mStr);
  if (isNaN(h) || isNaN(m)) return time24;
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const minFormatted = String(m).padStart(2, "0");
  const hourFormatted = String(h12).padStart(2, "0");
  return `${hourFormatted}:${minFormatted} ${period}`;
};

interface AttendanceTabProps {
  attendanceData?: Attendance[];
  currentEmployee?: any;
}

interface DayDetails {
  dateStr: string; // YYYY-MM-DD
  dayNum: number;
  dayName: string;
  fullDayName: string;
  isCurrentMonth: boolean;
  isToday: boolean;
  status: "Holiday" | "Leave" | "Weekly Off" | "Present" | "Half Day" | "Absent" | "Future" | "Check-In" | "Not Joined";
  badgeLabel: string;
  badgeEmoji: string;
  checkIn: string;
  checkOut: string;
  cardCheckIn?: string;
  cardCheckOut?: string;
  cardWorkingHours?: number;
  workingHours: number; // in hours float
  workingHoursFormatted: string; // e.g. "9h 13m"
  totalHoursFormatted?: string;
  permissionHours?: number;
  permissionLabel?: string;
  addedMinutes?: number;
  lunchMinutes: number;
  teaMinutes: number;
  holidayName?: string;
  holidayType?: string;
  leaveType?: string;
  leaveReason?: string;
  shift: string;
  lateBy: string;
  earlyOut: string;
  overtime: string;
  source: string;
  managerStatus: string;
  rawAttendanceRecord?: any;
  rawLeaveRecord?: any;
  baseWorkingHours?: number;
  rawPermissionRecords?: any[];
  halfDayDuration?: string;
  isOneDayWages?: boolean;
  wagesStatus?: string | null;
  isWeeklyOff?: boolean;
  isCompanyHoliday?: boolean;
  used_weekly_grace?: boolean;
  is_wfh?: boolean;
}

const AttendanceTab: React.FC<AttendanceTabProps> = ({ attendanceData: initialAttendanceProp = [], currentEmployee }) => {
  const today = new Date();

  /**
   * Computes the grace deadline date for the previous payroll month.
   * Starting from the 25th of the cutoff month, we count forward until
   * we have accumulated 2 working days (skipping Sundays, 2nd/4th Saturdays,
   * and any company holiday present in the given schedule).
   *
   * @param cutoffYear  - Year of the month that just closed (e.g. 2026 for October)
   * @param cutoffMonth - 1-indexed month that just closed (e.g. 10 for October)
   * @param schedule    - Array of schedule entries from /employee/holidays API
   * @returns Date object representing the last day on which previous-month corrections are allowed
   */
  const computeGraceDeadline = (cutoffYear: number, cutoffMonth: number, schedule: any[]): Date => {
    // Build a set of holiday/weekly-off dates from the schedule
    const nonWorkingDates = new Set<string>();
    (schedule || []).forEach((entry: any) => {
      const t = (entry.holiday_type || "").toLowerCase();
      if (t === "weekly off" || t === "public holiday" || t === "optional holiday" || t === "company leave") {
        nonWorkingDates.add(entry.date);
      }
    });

    // Helper: is a given Date object a working day?
    const isWorkingDay = (d: Date): boolean => {
      const dayOfWeek = d.getDay(); // 0=Sun, 6=Sat
      if (dayOfWeek === 0) return false; // Sunday — always off

      const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      if (nonWorkingDates.has(dateStr)) return false; // Published holiday or weekly off

      // 2nd and 4th Saturdays are weekly offs — count Saturdays in the month
      if (dayOfWeek === 6) {
        const dayNum = d.getDate();
        const satIndex = Math.ceil(dayNum / 7); // which Saturday of the month (1-indexed)
        if (satIndex === 2 || satIndex === 4) return false;
      }

      return true;
    };

    // Walk forward from the 25th counting 2 working days
    let cursor = new Date(cutoffYear, cutoffMonth - 1, 25); // 25th of cutoff month
    let workingDaysFound = 0;
    let deadline = cursor;

    while (workingDaysFound < 2) {
      if (isWorkingDay(cursor)) {
        workingDaysFound++;
        deadline = new Date(cursor);
      }
      if (workingDaysFound < 2) {
        cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1);
      }
    }

    return deadline;
  };

  /**
   * Returns the payroll month (1-12) whose attendance cycle is currently active.
   * The cycle for month M covers the 25th of (M-1) through the 24th of M.
   * During the 2-day grace window after the 24th we still remain on month M
   * so employees can still correct records before the new month's payroll opens.
   * On or after the 25th, the cycle is for the following month (e.g. Oct 25 - Nov 24 is November cycle).
   */
  const getInitialPayrollMonth = () => {
    const d = today.getDate();
    const m = today.getMonth() + 1; // 1-indexed

    if (d <= 24) {
      // Still inside current month's cycle (e.g., up to Oct 24 is October)
      return m;
    }

    // On or after the 25th: advance immediately to next payroll month (e.g., Oct 25+ is November)
    const next = m + 1;
    return next === 13 ? 1 : next;
  };

  const getInitialPayrollYear = () => {
    const d = today.getDate();
    const m = today.getMonth() + 1;
    const y = today.getFullYear();

    if (d <= 24) return y;

    // Advance year only if we were in December on or after the 25th
    return m === 12 ? y + 1 : y;
  };

  const [selectedMonth, setSelectedMonth] = useState<number>(getInitialPayrollMonth());
  const [selectedYear, setSelectedYear] = useState<number>(getInitialPayrollYear());
  const currentPayrollMonth = getInitialPayrollMonth();
  const currentPayrollYear = getInitialPayrollYear();
  const isCurrentPayrollMonthView = selectedMonth === currentPayrollMonth && selectedYear === currentPayrollYear;

  /**
   * Determines if a given attendance date can still be resolved/corrected.
   * Rules:
   *  1. Any date inside the currently viewed payroll month is always resolvable (if within current cycle up to today).
   *  2. For the *previous* payroll month: any date in that cycle (e.g. Sept 25 - Oct 24) is
   *     still resolvable if today falls within the 2-working-day grace window
   *     that starts on the 25th of the cutoff month (skipping weekends and public holidays).
   */
  const isResolvablePayrollDate = (dateStr: string) => {
    if (isCurrentPayrollMonthView) return true;

    // Check if the selected month is immediately preceding the current payroll month
    const isPrevPayrollMonth =
      (currentPayrollMonth === 1 && selectedMonth === 12 && selectedYear === currentPayrollYear - 1) ||
      (selectedMonth === currentPayrollMonth - 1 && selectedYear === currentPayrollYear);

    if (!isPrevPayrollMonth) return false;

    // Compute the grace deadline from the 25th of the previous month's cutoff
    const graceDeadline = computeGraceDeadline(selectedYear, selectedMonth, monthlySchedule);
    const graceDeadlineStr = `${graceDeadline.getFullYear()}-${String(graceDeadline.getMonth() + 1).padStart(2, "0")}-${String(graceDeadline.getDate()).padStart(2, "0")}`;
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

    return todayStr <= graceDeadlineStr;
  };
  const [viewMode, setViewMode] = useState<"calendar" | "grid">("grid");
  const [statusFilter, setStatusFilter] = useState<string>("All");

  // Fetched data
  const [monthlyAttendance, setMonthlyAttendance] = useState<any[]>([]);
  const [monthlySchedule, setMonthlySchedule] = useState<any[]>([]);
  const [approvedLeaves, setApprovedLeaves] = useState<any[]>([]);
  const [approvedOvertimeWages, setApprovedOvertimeWages] = useState<{
    days: number;
    dates: string[];
    status: string;
  } | null>(null);
  const [showODWDatesModal, setShowODWDatesModal] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  // Absent day resolution states
  const [resolvingCell, setResolvingCell] = useState<DayDetails | null>(null);
  const [isResolving, setIsResolving] = useState<boolean>(false);
  const [resolverBalances, setResolverBalances] = useState<any[]>([]);
  const [leavePolicies, setLeavePolicies] = useState<any[]>([]);
  const [isBalancesLoading, setIsBalancesLoading] = useState<boolean>(false);
  const [resolveReason, setResolveReason] = useState<string>("");
  const [resolveDuration, setResolveDuration] = useState<string>("Full Day");

  // Weekend / Holiday resolution states (One Day Wages)
  const [resolvingWeekendCell, setResolvingWeekendCell] = useState<DayDetails | null>(null);
  const [overtimeCompData, setOvertimeCompData] = useState<{
    isOpen: boolean;
    qualifyingDays: Eligible12HourDay[];
    qualifyingCount: number;
    compensationDays: number;
    cycleStart: string;
    cycleEnd: string;
    alreadyRequested: boolean;
    existingStatus?: string;
  } | null>(null);
  const [isSubmittingComp, setIsSubmittingComp] = useState(false);

  const handleOvertimeCompSubmit = async (reason: string, compDays: number) => {
    if (compDays <= 0) return;
    setIsSubmittingComp(true);
    try {
      const userStr = localStorage.getItem("user");
      const userObj = userStr ? JSON.parse(userStr) : {};
      // Use strictly company employee_id (no currentEmployee?.id fallback) to avoid colliding with another person's employee_id.
      const empId = currentEmployee?.employee_id || localStorage.getItem("employee_id");
      const empName = currentEmployee
        ? `${currentEmployee.first_name} ${currentEmployee.last_name}`
        : userObj.name || "Employee";

      const cycleStart = overtimeCompData?.cycleStart || todayKey;
      const cycleEnd = overtimeCompData?.cycleEnd || todayKey;

      const payload = {
        employee_id: empId,
        employee_name: empName,
        current_shift: `${compDays} Day(s) ODW`,
        requested_shift: `${compDays} Day(s) ODW`,
        current_work_mode: currentEmployee?.work_mode || "Office",
        requested_work_mode: currentEmployee?.work_mode || "Office",
        request_type: "One Day Wages",
        from_date: cycleStart,
        to_date: cycleEnd,
        reporting_manager: currentEmployee?.reporting_manager || "Admin",
        reason: reason,
      };

      const res = await apiService.post("/shifts/", payload);
      if (res.data?.success || res.status === 200 || res.status === 201) {
        toast.success(`Overtime ODW compensation request (+${compDays} Day(s)) submitted for manager approval!`);
        setOvertimeCompData(null);
      } else {
        toast.error(res.data?.message || "Failed to submit Overtime ODW request.");
      }
    } catch (err: any) {
      console.error("Error submitting overtime ODW compensation", err);
      toast.error("Failed to submit Overtime ODW request.");
    } finally {
      setIsSubmittingComp(false);
    }
  };

  const [wagesReason, setWagesReason] = useState<string>("");
  const [isSubmittingWages, setIsSubmittingWages] = useState<boolean>(false);
  const [fromTime, setFromTime] = useState<string>("09:00");
  const [toTime, setToTime] = useState<string>("18:00");

  // Attendance regularization edit states
  const [regularizingCell, setRegularizingCell] = useState<DayDetails | null>(null);
  const [regCheckIn, setRegCheckIn] = useState("09:00");
  const [regCheckOut, setRegCheckOut] = useState("18:00");
  const [regReason, setRegReason] = useState("");
  const [isSubmittingReg, setIsSubmittingReg] = useState(false);

  // Resolution Action Choice state (Step 1 Modal)
  const [actionChoiceCell, setActionChoiceCell] = useState<DayDetails | null>(null);

  // Permission Request states
  const [resolvingPermissionCell, setResolvingPermissionCell] = useState<DayDetails | null>(null);
  const [permFromTime, setPermFromTime] = useState<string>("");
  const [permToTime, setPermToTime] = useState<string>("");
  const [permReason, setPermReason] = useState<string>("");
  const [isSubmittingPerm, setIsSubmittingPerm] = useState<boolean>(false);

  useEffect(() => {
    setResolveReason("");
  }, [resolvingCell]);

  useEffect(() => {
    setWagesReason("");
    if (resolvingWeekendCell) {
      const parseTimeTo24h = (timeStr: string, defaultTime: string) => {
        if (!timeStr || timeStr === "-" || timeStr === "—") return defaultTime;
        const trimStr = timeStr.trim();
        const matches = trimStr.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
        if (!matches) return defaultTime;
        let hrs = parseInt(matches[1], 10);
        const mins = matches[2];
        const ampm = matches[3];
        if (ampm) {
          if (ampm.toUpperCase() === "PM" && hrs < 12) hrs += 12;
          if (ampm.toUpperCase() === "AM" && hrs === 12) hrs = 0;
        }
        return `${String(hrs).padStart(2, "0")}:${mins}`;
      };
      const inTime = resolvingWeekendCell.checkIn && resolvingWeekendCell.checkIn !== "-" && resolvingWeekendCell.checkIn !== "—"
        ? resolvingWeekendCell.checkIn
        : (resolvingWeekendCell.cardCheckIn || "09:00");
      const outTime = resolvingWeekendCell.checkOut && resolvingWeekendCell.checkOut !== "-" && resolvingWeekendCell.checkOut !== "—"
        ? resolvingWeekendCell.checkOut
        : (resolvingWeekendCell.cardCheckOut || "18:00");

      setFromTime(parseTimeTo24h(inTime, "09:00"));
      setToTime(parseTimeTo24h(outTime, "18:00"));
    } else {
      setFromTime("09:00");
      setToTime("18:00");
    }
  }, [resolvingWeekendCell]);

  useEffect(() => {
    if (regularizingCell) {
      const parseTimeTo24h = (timeStr: string, defaultTime: string) => {
        if (!timeStr || timeStr === "-" || timeStr === "—") return defaultTime;
        const trimStr = timeStr.trim();
        const matches = trimStr.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
        if (!matches) return defaultTime;
        let hrs = parseInt(matches[1], 10);
        const mins = matches[2];
        const ampm = matches[3];
        if (ampm) {
          if (ampm.toUpperCase() === "PM" && hrs < 12) hrs += 12;
          if (ampm.toUpperCase() === "AM" && hrs === 12) hrs = 0;
        }
        return `${String(hrs).padStart(2, "0")}:${mins}`;
      };

      setRegCheckIn(parseTimeTo24h(regularizingCell.checkIn, "09:00"));
      setRegCheckOut(parseTimeTo24h(regularizingCell.checkOut, "18:00"));
      setRegReason("");
    }
  }, [regularizingCell]);

  const userStr = localStorage.getItem("user");
  const user = userStr ? JSON.parse(userStr) : {};
  const userId = localStorage.getItem("user_id") || user.id || user.user_id;
  const loggedInEmployeeDbId = localStorage.getItem("employee_id");
  const isManager = ["manager", "team_lead", "service_manager", "lead"].includes((user?.access_level || "").toLowerCase());

  const fetchMonthData = async () => {
    setIsLoading(true);
    try {
      let prevMonth = selectedMonth - 1;
      let prevYear = selectedYear;
      if (prevMonth === 0) {
        prevMonth = 12;
        prevYear -= 1;
      }
      const startDateStr = `${prevYear}-${String(prevMonth).padStart(2, '0')}-25`;

      const empCompanyId = currentEmployee ? String(currentEmployee.employee_id) : String(user?.employee_id || "");
      const [attendanceRes, currentHolidaysRes, nextHolidaysRes, leavesRes, shiftsRes] = await Promise.all([
        userId
          ? apiService.get(`/attendance/history/${userId}`, { params: { start_date: startDateStr } }).catch(() => ({ data: [] }))
          : Promise.resolve({ data: [] }),
        apiService.get(`/employee/holidays`, { params: { month: prevMonth, year: prevYear } }).catch(() => ({ data: {} })),
        apiService.get(`/employee/holidays`, { params: { month: selectedMonth, year: selectedYear } }).catch(() => ({ data: {} })),
        apiService.get(`/leaves/`).catch(() => ({ data: [] })),
        empCompanyId
          ? apiService.get(`/shifts/employee/${empCompanyId}`).catch(() => ({ data: [] }))
          : Promise.resolve({ data: [] })
      ]);

      const attData = Array.isArray(attendanceRes.data) ? attendanceRes.data : [];
      setMonthlyAttendance(attData);

      const currentSched = currentHolidaysRes.data?.current_month_schedule || [];
      const nextSched = nextHolidaysRes.data?.current_month_schedule || [];
      const combinedSched = [...currentSched, ...nextSched];
      setMonthlySchedule(combinedSched);

      const allLeaves = Array.isArray(leavesRes.data) ? leavesRes.data : [];
      const myApprovedLeaves = allLeaves.filter((l: any) => {
        if ((l.status !== "Approved" && l.status !== "Pending") || (l.request_type !== "Leave" && l.request_type !== "Permission")) return false;
        const leaveEmpId = String(l.employee_id || "");

        // Strictly match against company employee_id
        const empCompanyId = currentEmployee ? String(currentEmployee.employee_id) : String(user?.employee_id || "");

        return Boolean(empCompanyId && leaveEmpId === empCompanyId);
      });
      setApprovedLeaves(myApprovedLeaves);

      // Aggregate ALL approved Overtime Compensation (ODW) claims for the current payroll cycle
      const shiftsList = Array.isArray(shiftsRes?.data) ? shiftsRes.data : [];
      const cycleStartStr = `${prevYear}-${String(prevMonth).padStart(2, '0')}-25`;
      const cycleEndStr = `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-24`;

      const approvedOTClaims = shiftsList.filter((s: any) => {
        if (s.request_type !== "One Day Wages" || s.status !== "Approved") return false;
        const isOT = (s.reason || "").includes("Overtime Compensation") || (s.requested_shift || "").includes("Day(s) ODW");
        return isOT && s.from_date >= cycleStartStr && s.to_date <= cycleEndStr;
      });

      if (approvedOTClaims.length > 0) {
        let totalBonusDays = 0;
        const allApprovedDatesSet = new Set<string>();

        approvedOTClaims.forEach((claim: any) => {
          let claimDays = 1.0;
          const daysMatch = (claim.requested_shift || "").match(/([\d\.]+)\s*Day/i) || (claim.reason || "").match(/Approved\s*([\d\.]+)\s*Day/i);
          if (daysMatch) {
            claimDays = parseFloat(daysMatch[1]);
          }
          totalBonusDays += claimDays;

          const reasonStr = claim.reason || "";
          const datesFound = Array.from(reasonStr.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)).map((m: any) => m[1]);
          const cycleDates = new Set([claim.from_date, claim.to_date]);
          const verifiedDates = datesFound.filter(d => !cycleDates.has(d));
          (verifiedDates.length > 0 ? verifiedDates : datesFound).forEach(d => allApprovedDatesSet.add(d));
        });

        const sortedDates = Array.from(allApprovedDatesSet).sort();

        setApprovedOvertimeWages({
          days: totalBonusDays,
          dates: sortedDates,
          status: "Approved"
        });
      } else {
        setApprovedOvertimeWages(null);
      }
    } catch (err) {
      console.error("Error loading attendance month data:", err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchMonthData();

    const handleRefresh = () => fetchMonthData();
    window.addEventListener("refreshAttendance", handleRefresh);
    window.addEventListener("refreshTeamStatus", handleRefresh);
    return () => {
      window.removeEventListener("refreshAttendance", handleRefresh);
      window.removeEventListener("refreshTeamStatus", handleRefresh);
    };
  }, [selectedMonth, selectedYear, userId]);

  useEffect(() => {
        // Always pass company employee_id (not employees.id) so backend lookups don't collide with another user's user_id/employee_id.
    const targetEmpId = currentEmployee?.employee_id || loggedInEmployeeDbId;
    if (!resolvingCell || !targetEmpId) return;
    const fetchBalances = async () => {
      setIsBalancesLoading(true);
      try {
        const [resBal, resPol] = await Promise.all([
          apiService.get(`/leaves/balances/${targetEmpId}`),
          apiService.get("/leaves/policies")
        ]);
        setResolverBalances(resBal.data);

        const userGender = (currentEmployee?.gender || "").trim().toLowerCase();
        const activePols = resPol.data.filter((p: any) => {
          const polGender = (p.applicable_gender || "All").trim().toLowerCase();
          return polGender === "all" || polGender === userGender;
        });
        setLeavePolicies(activePols);
      } catch (err) {
        console.error("Failed to load balances or policies", err);
      } finally {
        setIsBalancesLoading(false);
      }
    };
    fetchBalances();
  }, [resolvingCell, currentEmployee, loggedInEmployeeDbId]);


  const submitResolveAbsent = async (action: string) => {
        // Always pass company employee_id (not employees.id) so backend lookups don't collide with another user's user_id/employee_id.
    const targetEmpId = currentEmployee?.employee_id || loggedInEmployeeDbId;
    if (!resolvingCell || !targetEmpId) return;

    if (!resolveReason.trim()) {
      toast.error("Please enter a reason for resolving this absent day");
      return;
    }

    const durationAmount = resolveDuration === "Full Day" ? 1 : 0.5;
    if (action !== "LOP") {
      const balObj = resolverBalances.find(b => b.leave_type.toLowerCase() === action.toLowerCase());
      const balance = balObj ? (balObj.available ?? 0) : 0;
      if (balance < durationAmount) {
        toast.error(`Not enough ${action} balance (need ${durationAmount})`);
        return;
      }
    }

    setIsResolving(true);
    try {
      const res = await apiService.post("/leaves/resolve-absent", {
        employee_id: currentEmployee?.employee_id,
        date: resolvingCell.dateStr,
        action,
        reason: resolveReason.trim(),
        duration: resolveDuration
      });
      if (res.data.success) {
        toast.success(res.data.message || "Attendance updated successfully");
        setResolvingCell(null);
        fetchMonthData();
      } else {
        toast.error(res.data.error || "Failed to resolve absent day");
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.error || "Error resolving absent day";
      toast.error(errorMsg);
    } finally {
      setIsResolving(false);
    }
  };

  const submitResolveWeekend = async () => {
        // Always pass company employee_id (not employees.id) so backend lookups don't collide with another user's user_id/employee_id.
    const targetEmpId = currentEmployee?.employee_id || loggedInEmployeeDbId;
    if (!resolvingWeekendCell || !targetEmpId) return;

    if (!fromTime || !toTime) {
      toast.error("Please enter both check-in (From) and check-out (To) times");
      return;
    }

    if (fromTime >= toTime) {
      toast.error("From Time must be earlier than To Time");
      return;
    }

    if (!wagesReason.trim()) {
      toast.error("Please enter a reason for claiming One Day Wages");
      return;
    }

    setIsSubmittingWages(true);
    try {
      const userStr = localStorage.getItem("user");
      const userObj = userStr ? JSON.parse(userStr) : {};

      const payload = {
        employee_id: currentEmployee?.employee_id,
        employee_name: currentEmployee ? `${currentEmployee.first_name} ${currentEmployee.last_name}` : userObj.name || "Employee",
        current_shift: fromTime,
        requested_shift: toTime,
        current_work_mode: currentEmployee?.work_mode || "Office",
        requested_work_mode: currentEmployee?.work_mode || "Office",
        request_type: "One Day Wages",
        from_date: resolvingWeekendCell.dateStr,
        to_date: resolvingWeekendCell.dateStr,
        reporting_manager: currentEmployee?.reporting_manager || "Admin",
        reason: `[Claimed Hours: ${fromTime} - ${toTime}] | ${wagesReason.trim()}`
      };

      const res = await apiService.post("/shifts/", payload);
      if (res.data.success || res.status === 200 || res.status === 201) {
        toast.success("One Day Wages request submitted for manager approval.");
        setResolvingWeekendCell(null);
        fetchMonthData();
      } else {
        toast.error(res.data.message || "Failed to submit One Day Wages request");
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.response?.data?.error || "Error submitting request";
      toast.error(errorMsg);
    } finally {
      setIsSubmittingWages(false);
    }
  };

  const submitRegularizationRequest = async () => {
        // Always pass company employee_id (not employees.id) so backend lookups don't collide with another user's user_id/employee_id.
    const targetEmpId = currentEmployee?.employee_id || loggedInEmployeeDbId;
    if (!regularizingCell || !targetEmpId) return;

    if (!regCheckIn || !regCheckOut) {
      toast.error("Please enter both check-in and check-out times");
      return;
    }

    const hasCheckIn = !!(regularizingCell.checkIn && regularizingCell.checkIn !== "-" && regularizingCell.checkIn !== "—");
    const hasCheckOut = !!(regularizingCell.checkOut && regularizingCell.checkOut !== "-" && regularizingCell.checkOut !== "—");
    if (hasCheckIn && hasCheckOut) {
      toast.error("This date already has check-in and check-out times recorded. Adjustment cannot be submitted.");
      return;
    }

    if (!regReason.trim()) {
      toast.error("Please enter a reason for the adjustment request");
      return;
    }

    // Block re-submission if a regularization is already Pending or Approved
    const rawRec = regularizingCell.rawAttendanceRecord;
    if (rawRec?.is_regularization) {
      const ms = rawRec.manager_status || "";
      if (ms === "Clarification Provided" || ms === "Approved") {
        const label = ms === "Clarification Provided" ? "pending approval" : "already approved";
        toast.error(`A time adjustment for ${regularizingCell.dateStr} is ${label}. Please wait for the manager to reject it before re-submitting.`);
        return;
      }
    }

    setIsSubmittingReg(true);
    try {
      const res = await apiService.put(`/attendance/submit-regularization/${targetEmpId}`, {
        date: regularizingCell.dateStr,
        check_in: regCheckIn,
        check_out: regCheckOut,
        reason: regReason.trim()
      });
      if (res.data.success || res.status === 200) {
        toast.success("Adjustment request submitted to manager for approval");
        setRegularizingCell(null);
        fetchMonthData();
      } else {
        toast.error(res.data.error || "Failed to submit adjustment request");
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.error || "Error submitting adjustment request";
      toast.error(errorMsg);
    } finally {
      setIsSubmittingReg(false);
    }
  };


  const submitPermissionRequest = async () => {
        // Always pass company employee_id (not employees.id) so backend lookups don't collide with another user's user_id/employee_id.
    const targetEmpId = currentEmployee?.employee_id || loggedInEmployeeDbId;
    if (!resolvingPermissionCell || !targetEmpId) return;

    if (!permFromTime || !permToTime) {
      toast.error("Please enter both From and To times for permission");
      return;
    }

    if (permFromTime >= permToTime) {
      toast.error("From Time must be earlier than To Time");
      return;
    }

    const [fh, fm] = permFromTime.split(":").map(Number);
    const [th, tm] = permToTime.split(":").map(Number);
    const requestedMinutes = (th * 60 + tm) - (fh * 60 + fm);
    if (requestedMinutes !== 60) {
      toast.error("Permission duration must be exactly 1 hour.");
      return;
    }

    if (!permReason.trim()) {
      toast.error("Please enter a reason for the permission request");
      return;
    }

    // Block re-submission if employee already has a Pending or Approved permission on this date
    if (resolvingPermissionCell.rawPermissionRecords && resolvingPermissionCell.rawPermissionRecords.length > 0) {
      const hasPendingOrApproved = resolvingPermissionCell.rawPermissionRecords.some(
        (p: any) => p.status === "Pending" || p.status === "Approved"
      );
      if (hasPendingOrApproved) {
        toast.error(`You already have a Pending or Approved permission request for ${resolvingPermissionCell.dateStr}. Only one request per day is allowed.`);
        return;
      }
    }

    setIsSubmittingPerm(true);
    try {
      const userStr = localStorage.getItem("user");
      const userObj = userStr ? JSON.parse(userStr) : {};

      const targetEmpCode = currentEmployee?.employee_id;

      const payload = {
        employee_id: targetEmpCode,
        employee_name: currentEmployee ? `${currentEmployee.first_name} ${currentEmployee.last_name}` : userObj.name || "Employee",
        request_type: "Permission",
        permission_date: resolvingPermissionCell.dateStr,
        from_time: permFromTime,
        to_time: permToTime,
        reporting_manager: currentEmployee?.reporting_manager || "Admin",
        reason: permReason.trim()
      };

      const res = await apiService.post("/leaves/", payload);
      if (res.data.success || res.status === 200 || res.status === 201) {
        toast.success("Permission request submitted to manager for approval");
        setResolvingPermissionCell(null);
        fetchMonthData();
      } else {
        toast.error(res.data.message || res.data.error || "Failed to submit permission request");
      }
    } catch (err: any) {
      const errorMsg = err.response?.data?.message || err.response?.data?.error || "Error submitting permission request";
      toast.error(errorMsg);
    } finally {
      setIsSubmittingPerm(false);
    }
  };

  const handleSelectLeave = (cell: DayDetails) => {
    let dur = "Full Day";
    if (cell.status === "Half Day" || (cell.status === "Leave" && cell.halfDayDuration)) {
      if (cell.leaveReason?.includes("First Half") || cell.rawLeaveRecord?.from_time?.startsWith("09:00")) {
        dur = "Second Half";
      } else if (cell.leaveReason?.includes("Second Half") || cell.rawLeaveRecord?.from_time?.startsWith("13:30")) {
        dur = "First Half";
      } else {
        dur = "First Half";
      }
    }
    setResolveDuration(dur);
    setActionChoiceCell(null);
    setResolvingCell(cell);
  };

  const handleSelectRegularization = (cell: DayDetails) => {
    setActionChoiceCell(null);
    setRegularizingCell(cell);
  };

  const handleSelectPermission = (cell: DayDetails) => {
    setActionChoiceCell(null);
    setPermFromTime("");
    setPermToTime("");
    setPermReason("");
    setResolvingPermissionCell(cell);
  };

  const handleCellClick = async (cell: DayDetails) => {
    // Prevent clicking on today's cell if the user has checked in but not yet checked out
    const isOngoingToday = cell.isToday && cell.checkIn !== "-" && cell.checkIn !== "" && (cell.checkOut === "-" || cell.checkOut === "");
    if (isOngoingToday) return;

    // --- OVERTIME COMPENSATION CLAIM ON PRESENT CLICK ---
    // Present day attendance stays "Present". Employee claims additional ODW salary compensation!
    if (!isManager && (cell.status === "Present" || cell.badgeLabel?.includes("Present"))) {
      try {
        const empId = currentEmployee?.employee_id || localStorage.getItem("employee_id");
        const res = await apiService.get("/attendance/check-overtime-odw-eligibility", {
          params: {
            ...(empId ? { employee_id: empId } : {}),
            month: selectedMonth,
            year: selectedYear,
          }
        });
        const data = res.data;
        if (data && data.success && data.eligible) {
          setOvertimeCompData({
            isOpen: true,
            qualifyingDays: data.qualifying_days || [],
            qualifyingCount: data.qualifying_count,
            compensationDays: data.compensation_days,
            cycleStart: data.cycle_start,
            cycleEnd: data.cycle_end,
            alreadyRequested: data.already_requested,
            existingStatus: data.existing_status,
          });
          return;
        } else if (data && data.success && !data.eligible) {
          const qCount = data.qualifying_count || 0;
          if (qCount > 0) {
            toast(`You have ${qCount} day(s) of 12+ hours worked. Work 3 days of 12h to earn 1 day's extra ODW salary!`, {
              icon: 'ℹ️',
            });
          } else {
            toast("No qualifying 12+ hour work days recorded in this cycle yet.", { icon: 'ℹ️' });
          }
          return;
        } else if (data && !data.success) {
          toast.error(data.message || "Could not check overtime eligibility");
          return;
        }
      } catch (err) {
        console.error("Overtime ODW check failed on Present click", err);
        toast.error("Unable to check Overtime eligibility");
        return;
      }
    }

    const noLeaveOrHalf = (!cell.leaveType || cell.halfDayDuration);
    const isResolvable = isResolvablePayrollDate(cell.dateStr);

    if (
      isResolvable &&
      (cell.status === "Absent" || cell.status === "Half Day" || cell.status === "Leave" || cell.badgeLabel?.includes("Loss of Pay")) &&
      noLeaveOrHalf &&
      cell.dateStr <= todayKey &&
      (!cell.badgeLabel || (!cell.badgeLabel.includes("Half Day Present") && !cell.badgeLabel.includes("Pending Reg")))
    ) {
      setActionChoiceCell(cell);
    } else if (
      !isManager &&
      isResolvable &&
      (cell.status === "Weekly Off" || cell.status === "Holiday" || cell.isWeeklyOff || cell.isCompanyHoliday) &&
      (!cell.wagesStatus || cell.wagesStatus === "Rejected" || cell.wagesStatus === "Cancelled") &&
      cell.dateStr <= todayKey
    ) {
      // If employee is clicking on TODAY's Weekoff / Holiday:
      // They MUST check in AND check out before applying for One Day Wages!
      if (cell.dateStr === todayKey) {
        const hasCheckIn = !!(
          (cell.checkIn && cell.checkIn !== "-" && cell.checkIn !== "—") ||
          (cell.cardCheckIn && cell.cardCheckIn !== "-" && cell.cardCheckIn !== "—")
        );
        const hasCheckOut = !!(
          (cell.checkOut && cell.checkOut !== "-" && cell.checkOut !== "—") ||
          (cell.cardCheckOut && cell.cardCheckOut !== "-" && cell.cardCheckOut !== "—")
        );

        if (!hasCheckIn) {
          toast.error("You cannot claim One Day Wages for today without checking in. Please check in and complete your shift first.");
          return;
        }

        if (!hasCheckOut) {
          toast.error("You are currently checked in. Please complete your check-out at the end of your shift before claiming One Day Wages.");
          return;
        }
      }

      setResolvingWeekendCell(cell);
    } else if (
      isResolvable &&
      cell.dateStr < todayKey &&
      cell.status !== "Future" &&
      cell.status !== "Not Joined" &&
      cell.status !== "Present" &&
      cell.status !== "Weekly Off" &&
      cell.status !== "Holiday" &&
      !cell.isWeeklyOff &&
      !cell.isCompanyHoliday &&
      !cell.wagesStatus &&
      noLeaveOrHalf &&
      (!cell.badgeLabel || (!cell.badgeLabel.includes("Half Day Present") && !cell.badgeLabel.includes("Pending Reg")))
    ) {
      setActionChoiceCell(cell);
    }
  };

  // Format decimal hours to "Xh Ym"
  const formatHoursMinutes = (hoursDecimal: number): string => {
    if (!hoursDecimal || hoursDecimal <= 0) return "0h";
    const totalMinutes = Math.round(hoursDecimal * 60);
    const hrs = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    if (mins === 0) return `${hrs}h`;
    if (hrs === 0) return `${mins}m`;
    return `${hrs}h ${mins}m`;
  };

  // Helper: Get YYYY-MM-DD string
  const getTodayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const todayKey = getTodayKey();

  // Navigation handlers
  const handlePrevMonth = () => {
    if (selectedMonth === 1) {
      setSelectedMonth(12);
      setSelectedYear(prev => prev - 1);
    } else {
      setSelectedMonth(prev => prev - 1);
    }
  };

  const handleNextMonth = () => {
    if (selectedMonth === 12) {
      setSelectedMonth(1);
      setSelectedYear(prev => prev + 1);
    } else {
      setSelectedMonth(prev => prev + 1);
    }
  };

  const handleTodayClick = () => {
    // Reuse the same grace-aware logic as the initial state so that pressing
    // "Today" always jumps to the correct payroll month (previous month during
    // the 2-working-day grace window, next month once grace is over).
    setSelectedMonth(getInitialPayrollMonth());
    setSelectedYear(getInitialPayrollYear());
  };

  // Start date: 25th of previous month
  const startDate = new Date(selectedYear, selectedMonth - 2, 25);
  // End date: 24th of current month
  const endDate = new Date(selectedYear, selectedMonth - 1, 24);
  const firstDayOfWeek = startDate.getDay();

  // Build daily data map
  const daysDataList: DayDetails[] = [];

  let currentDate = new Date(startDate);
  while (currentDate <= endDate) {
    const year = currentDate.getFullYear();
    const month = currentDate.getMonth() + 1; // 1-12
    const day = currentDate.getDate();
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const dateObj = new Date(currentDate);
    const dayOfWeekIdx = dateObj.getDay();
    const dayName = WEEKDAYS[dayOfWeekIdx];
    const fullDayName = FULL_WEEKDAYS[dayOfWeekIdx];
    const isToday = dateStr === todayKey;
    const isFuture = dateStr > todayKey;
    const joiningDateStr = currentEmployee?.joining_date || user?.joining_date;
    const isBeforeJoining = joiningDateStr && dateStr < joiningDateStr.split("T")[0];

    // Check Priority Rules:
    const schedDay = monthlySchedule.find((s: any) => s.date === dateStr);

    // 1. Published Official Company Holiday (added/updated by HR)
    const isCompanyHoliday = Boolean(
      schedDay?.is_holiday &&
      schedDay?.holiday_type !== "Weekly Off" &&
      !schedDay?.name?.includes("Weekly Off")
    );
    const holidayName = isCompanyHoliday ? (schedDay?.name || schedDay?.holiday_name || "Company Holiday") : undefined;
    const holidayType = isCompanyHoliday ? (schedDay?.holiday_type || "Holiday") : undefined;

    // 2. Approved Leaves (Support multiple half-day leaves on same day)
    const matchedLeaves = approvedLeaves.filter((l: any) => {
      if (l.request_type !== "Leave") return false;
      const isCancelled = l.cancelled_dates?.includes(dateStr);
      return l.from_date <= dateStr && l.to_date >= dateStr && !isCancelled;
    });

    // Approved Permissions
    const matchedPermissions = approvedLeaves.filter((l: any) => {
      if (l.request_type !== "Permission") return false;
      return l.permission_date === dateStr;
    });

    // 3. Weekly Off (Sunday or Saturday Off)
    const isWeeklyOff = Boolean(
      schedDay?.is_weekend ||
      schedDay?.holiday_type === "Weekly Off" ||
      schedDay?.name?.includes("Weekly Off") ||
      dayOfWeekIdx === 0
    );

    // 4. Attendance Record (Present / Half Day)
    const attRec = monthlyAttendance.find((a: any) => a.date === dateStr);

    let status: DayDetails["status"] = "Absent";
    let badgeLabel = "Absent";
    let badgeEmoji = "";
    let checkIn = "-";
    let checkOut = "-";
    let cardCheckIn = "-";
    let cardCheckOut = "-";
    let cardWorkingHours = 0;
    let workingHours = 0;
    let baseWorkingHours = 0;
    let totalHours = 0;
    let workingHoursFormatted = "0h";
    let lunchMinutes = 0;
    let teaMinutes = 0;
    let leaveType = undefined;
    let leaveReason = undefined;
    let shift = user.shift_timing || "General Shift";
    let lateBy = "00:00";
    let earlyOut = "00:00";
    let overtime = "00:00";
    let source = "Web App";
    let managerStatus = "Approved";
    let halfDayDuration: string | undefined = undefined;

    let permissionHours = 0;
    let permissionLabel = "";
    if (matchedPermissions.length > 0) {
      const pLabels: string[] = [];
      matchedPermissions.forEach((p: any) => {
        if (p.status === "Approved" && p.from_time && p.to_time) {
          const [fH, fM] = p.from_time.split(":");
          const [tH, tM] = p.to_time.split(":");
          const fMins = parseInt(fH) * 60 + parseInt(fM);
          const tMins = parseInt(tH) * 60 + parseInt(tM);
          permissionHours += Math.max(0, tMins - fMins) / 60;

          const format12 = (hrs: number, mins: number) => {
            const ampm = hrs < 12 ? "AM" : "PM";
            const h12 = hrs % 12 || 12;
            return `${String(h12).padStart(2, "0")}:${String(mins).padStart(2, "0")} ${ampm}`;
          };
          pLabels.push(`${format12(parseInt(fH), parseInt(fM))} – ${format12(parseInt(tH), parseInt(tM))}`);
        }
      });
      permissionLabel = pLabels.join(", ");
    }

    let addedMinutes = 0;
    let totalHoursFormatted = "0h";

    if (attRec) {
      checkIn = attRec.checkIn || attRec.check_in || "-";
      checkOut = attRec.checkOut || attRec.check_out || "-";
      cardCheckIn = attRec.cardCheckIn || attRec.card_check_in || "-";
      cardCheckOut = attRec.cardCheckOut || attRec.card_check_out || "-";
      cardWorkingHours = Number(attRec.cardWorkingHours || attRec.card_working_hours || 0);
      baseWorkingHours = Number(attRec.workingHours || attRec.working_hours || 0);

      const hasCheckedIn = checkIn !== "-" && checkIn !== "";
      workingHours = baseWorkingHours;

      workingHoursFormatted = formatHoursMinutes(workingHours);
      lunchMinutes = Number(attRec.lunchMinutes || attRec.lunch_minutes || 0);
      teaMinutes = Number(attRec.teaMinutes || attRec.tea_minutes || 0);
      if (attRec.shift) shift = attRec.shift;
      if (attRec.managerStatus) managerStatus = attRec.managerStatus;

      // Calculate total/gross hours
      totalHours = Number(attRec.gross_hours || attRec.grossHours || attRec.total_hours || attRec.totalHours || 0);
      if (totalHours <= 0 && hasCheckedIn) {
        totalHours = baseWorkingHours + ((lunchMinutes + teaMinutes) / 60);
      }
      totalHoursFormatted = formatHoursMinutes(totalHours);
      addedMinutes = Number(attRec.addedMinutes || attRec.added_minutes || 0);

      // Overtime calculation based on Total Hours (>9h)
      if (totalHours > 9) {
        const otVal = totalHours - 9;
        overtime = formatHoursMinutes(otVal);
      }
    }

    const wagesStatus = attRec?.wages_status || null;
    const hasWorkedAndApproved = (checkIn !== "-" && checkIn !== "") && (managerStatus === "Approved") && (attRec?.status !== "Leave");
    const isOneDayWages = wagesStatus === "Approved";

    const isCheckedInActive = isToday && (
      (checkIn !== "-" && checkIn !== "" && (checkOut === "-" || checkOut === "")) ||
      (cardCheckIn !== "-" && cardCheckIn !== "" && (cardCheckOut === "-" || cardCheckOut === ""))
    );

    if (isBeforeJoining && !attRec) {
      status = "Not Joined";
      badgeLabel = "Not Joined";
      badgeEmoji = "";
    } else if (isCheckedInActive) {
      status = "Check-In";
      badgeLabel = "Check-In";
      badgeEmoji = "";

      if (matchedLeaves.length > 0 && !isOneDayWages) {
        const matchedLeave = matchedLeaves[0];
        const isHalfDay = matchedLeave.total_days != null && Number(matchedLeave.total_days) <= 0.5;
        if (isHalfDay) {
          const leaveName = matchedLeave.leave_type || "Leave";
          let durationStr = "";
          if (matchedLeave.reason?.includes("First Half")) {
            durationStr = " (First Half)";
            badgeLabel = leaveName + durationStr + " & Check-In";
          } else if (matchedLeave.reason?.includes("Second Half")) {
            durationStr = " (Second Half)";
            badgeLabel = "Check-In & " + leaveName + durationStr;
          } else {
            durationStr = " (Half Day)";
            badgeLabel = leaveName + durationStr + " & Check-In";
          }
        }
      }
    } else if (isCompanyHoliday && !isOneDayWages) {
      status = "Holiday";
      badgeLabel = holidayName || "Company Holiday";
      badgeEmoji = "";
    } else if (isWeeklyOff && !isOneDayWages) {
      status = "Weekly Off";
      badgeLabel = "Week Off";
      badgeEmoji = "";
    } else if (matchedLeaves.length > 0 && !isOneDayWages) {
      if (matchedLeaves.length === 2 && matchedLeaves.every((l: any) => l.total_days != null && Number(l.total_days) <= 0.5)) {
        const l1 = matchedLeaves[0];
        const l2 = matchedLeaves[1];

        const getDur = (l: any) => l.reason?.includes("First Half") ? " (First Half)" : l.reason?.includes("Second Half") ? " (Second Half)" : " (Half)";

        status = "Leave";
        badgeLabel = `${l1.leave_type || "Leave"}${getDur(l1)}${l1.status === "Pending" ? " (Pending)" : ""} & ${l2.leave_type || "Leave"}${getDur(l2)}${l2.status === "Pending" ? " (Pending)" : ""}`;
        badgeEmoji = "";
        leaveType = `${l1.leave_type} & ${l2.leave_type}`;
        leaveReason = `${l1.reason} & ${l2.reason}`;
        halfDayDuration = undefined;
      } else {
        const matchedLeave = matchedLeaves[0];
        const leaveTypeLower = matchedLeave.leave_type?.toLowerCase() || "";
        const isLopLeave = leaveTypeLower.includes("loss of pay") || /\blop\b/.test(leaveTypeLower) || leaveTypeLower.includes("unpaid leave");
        const isPending = matchedLeave.status === "Pending";
        const isHalfDay = matchedLeave.total_days != null && Number(matchedLeave.total_days) <= 0.5;

        let durationStr = "";
        halfDayDuration = undefined;
        if (isHalfDay) {
          if (matchedLeave.reason?.includes("First Half")) {
            durationStr = " (First Half)";
            halfDayDuration = "First Half";
          } else if (matchedLeave.reason?.includes("Second Half")) {
            durationStr = " (Second Half)";
            halfDayDuration = "Second Half";
          } else {
            durationStr = " (Half Day)";
            halfDayDuration = "Half Day";
          }
        }

        let otherHalfStatusStr = "";
        const isPmTab = Boolean(
          (currentEmployee?.work_mode || "").trim().toUpperCase() === "PM" ||
          (currentEmployee as any)?.is_pm_mode ||
          (attRec?.work_mode || "").trim().toUpperCase() === "PM" ||
          attRec?.is_pm_mode
        );
        if (isHalfDay && dateStr <= todayKey && !isFuture) {
          const addedMins = Number(attRec?.added_minutes || attRec?.addedMinutes || 0);
          if (isHalfDayPresent(totalHours, permissionHours, cardWorkingHours, isPmTab, addedMins)) {
            otherHalfStatusStr = "Half Day Present & ";
          } else {
            otherHalfStatusStr = "Half Day Absent & ";
          }
        }

        if (isLopLeave) {
          status = isHalfDay ? "Half Day" : "Absent";
          badgeLabel = otherHalfStatusStr + (matchedLeave.leave_type || "Loss of Pay") + durationStr + (isPending ? " (Pending)" : "");
          badgeEmoji = "";
        } else {
          status = "Leave";
          badgeLabel = otherHalfStatusStr + (matchedLeave.leave_type || "Leave") + durationStr + (isPending ? " (Pending)" : "");
          badgeEmoji = "";
        }
        leaveType = matchedLeave.leave_type;
        leaveReason = matchedLeave.reason;
      }
    } else if (attRec) {
      // If the database status is explicitly set, respect it completely (Present, Half Day, Absent, Leave, Weekly Off, Holiday, etc.)
      const dbStatus = attRec.status;
      if (dbStatus) {
        status = dbStatus as any;
        badgeLabel = dbStatus;
        badgeEmoji = "";
      } else if (checkIn !== "-" && checkIn !== "") {
        // Fallback to Present vs Half Day vs Absent thresholds if db status is null/empty
        if (totalHours > 0 && Math.round(totalHours * 60) < 240) {
          status = "Absent";
          badgeLabel = "Absent";
          badgeEmoji = "";
        } else if (Math.round(totalHours * 60) >= 240 && totalHours < 7) {
          status = "Half Day";
          badgeLabel = "Half Day";
          badgeEmoji = "";
        } else if (totalHours >= 7) {
          status = "Present";
          badgeLabel = "Present";
          badgeEmoji = "";
        } else {
          if (isToday) {
            status = "Half Day";
            badgeLabel = "Half Day";
            badgeEmoji = "";
          } else {
            status = "Absent";
            badgeLabel = "Absent";
            badgeEmoji = "";
          }
        }
      } else {
        status = "Absent";
        badgeLabel = "Absent";
        badgeEmoji = "";
      }
    } else if (isFuture) {
      status = "Future";
      badgeLabel = "Upcoming";
      badgeEmoji = "";
    } else {
      // Past working day with no attendance
      status = "Absent";
      badgeLabel = "Absent";
      badgeEmoji = "";
    }

    if (attRec?.is_regularization === true && attRec?.manager_status !== "Approved" && attRec?.manager_status !== "Rejected") {
      if (badgeLabel.includes("Half Day Present")) {
        badgeLabel = "Half Day Present & Pending Reg.";
      } else {
        badgeLabel = "Pending Regularization";
        status = "Absent";
      }

    }


    daysDataList.push({
      dateStr,
      dayNum: day,
      dayName,
      fullDayName,
      isCurrentMonth: true,
      isToday,
      status,
      badgeLabel,
      badgeEmoji,
      checkIn,
      checkOut,
      cardCheckIn,
      cardCheckOut,
      cardWorkingHours,
      workingHours,
      workingHoursFormatted,
      totalHoursFormatted,
      permissionHours,
      permissionLabel,
      addedMinutes,
      lunchMinutes,
      teaMinutes,
      holidayName,
      holidayType,
      leaveType,
      leaveReason,
      shift,
      lateBy,
      earlyOut,
      overtime,
      source,
      managerStatus,
      rawAttendanceRecord: attRec,
      rawLeaveRecord: matchedLeaves.length > 0 ? matchedLeaves[0] : undefined,
      baseWorkingHours: baseWorkingHours,
      rawPermissionRecords: matchedPermissions,
      halfDayDuration,
      isOneDayWages,
      wagesStatus,
      isWeeklyOff,
      isCompanyHoliday,
      used_weekly_grace: attRec?.used_weekly_grace || false,
      is_wfh: Boolean(attRec?.is_wfh || attRec?.is_wfh_day)
    });

    currentDate.setDate(currentDate.getDate() + 1);
  }

  // Monthly Summary Calculations
  let presentCount = 0;
  let absentCount = 0;
  let leaveCount = 0;
  let weeklyOffCount = 0;
  let holidayCount = 0;

  daysDataList.forEach(d => {
    if (d.dateStr > todayKey) return;

    if (d.status === "Present" || d.status === "Check-In") {
      presentCount += 1;
    } else if (d.status === "Absent") {
      // Don't penalize today as LOP if they just haven't checked in yet, unless it's explicitly marked in DB
      if (d.dateStr < todayKey || d.rawAttendanceRecord?.status === "Absent" || d.rawLeaveRecord?.leave_type?.toLowerCase().includes("lop")) {
        absentCount += 1;
      }
    } else if (d.status === "Weekly Off") {
      weeklyOffCount += 1;
    } else if (d.status === "Holiday") {
      holidayCount += 1;
    } else if (d.status === "Half Day") {
      presentCount += 0.5;
      absentCount += 0.5;
    } else if (d.status === "Leave") {
      if (d.halfDayDuration) {
        leaveCount += 0.5;
        if (d.badgeLabel?.includes("Present")) {
          presentCount += 0.5;
        } else {
          absentCount += 0.5;
        }
      } else {
        leaveCount += 1;
      }
    }
  });

  const totalPresentDays = presentCount + leaveCount + holidayCount + weeklyOffCount;
  const totalWorkedAndAbsent = presentCount + absentCount;
  const attendancePercentage = totalWorkedAndAbsent > 0
    ? Math.round((presentCount / totalWorkedAndAbsent) * 100)
    : 100;

  // Filtered Grid View records (reversed to show newest days first, only up to today's date)
  const filteredGridDays = daysDataList.filter(d => {
    if (d.dateStr > todayKey) return false;
    if (d.status === "Future" || d.status === "Not Joined") return false;
    if (statusFilter === "All") return true;
    if (statusFilter === "Present" && d.status === "Check-In") return true;
    return d.status.toLowerCase() === statusFilter.toLowerCase();
  }).reverse();

  // Calendar Grid Padding Slots
  const calendarCells: (DayDetails | null)[] = [];
  for (let i = 0; i < firstDayOfWeek; i++) {
    calendarCells.push(null);
  }
  for (const dayObj of daysDataList) {
    calendarCells.push(dayObj);
  }

  return (
    <div className="space-y-6 relative">
      {isLoading && <BookLoader />}
      {/* Page Header & View Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white p-5 rounded-2xl border border-neutral-200 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-primary-500/10 rounded-xl text-primary-500">
            <CalendarIcon className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-neutral-850">Employee Attendance</h2>
            <p className="text-xs text-neutral-500 font-medium mt-0.5">Track daily check-in, check-out, working hours, and monthly attendance timeline</p>
          </div>
        </div>
      </div>


      {/* Dynamic Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 w-full">
        <StatCard icon={CheckCircleIcon} title="Present Days" value={totalPresentDays} subtitle="" trend="normal" color="green" />
        <StatCard icon={UserMinusIcon} title="Absent Days (LOP)" value={absentCount} subtitle="" trend="normal" color="red" />
        <StatCard icon={CalendarDaysIcon} title="Paid Leave" value={leaveCount} subtitle="" trend="normal" color="purple" />
        <div className="rounded-xl bg-white border border-amber-200/90 shadow-card p-4 hover:border-amber-300 transition-all flex items-start gap-3.5 relative overflow-hidden group">
          <div className="absolute top-0 right-0 w-20 h-20 bg-gradient-to-bl from-amber-100/50 via-amber-50/20 to-transparent rounded-bl-full pointer-events-none" />
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-700 border border-amber-200/80 shadow-2xs">
            <SparklesIcon className="h-5 w-5" />
          </div>
          <div className="flex-1 min-w-0 z-10">
            <div className="flex items-center justify-between gap-1">
              <p className="text-[11px] font-bold uppercase tracking-wider text-amber-800/80 truncate">
                Overtime ODW Wages
              </p>
              {approvedOvertimeWages && (
                <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 shrink-0">
                  Approved
                </span>
              )}
            </div>
            <p className="mt-1 text-2xl font-black text-neutral-850 tracking-tight">
              {approvedOvertimeWages ? `+${approvedOvertimeWages.days} Day${approvedOvertimeWages.days > 1 ? 's' : ''}` : '0 Day'}
            </p>
            {approvedOvertimeWages && approvedOvertimeWages.dates.length > 0 ? (
              <div className="mt-1 flex items-center justify-between gap-1 flex-wrap">
                <button
                  type="button"
                  onClick={() => setShowODWDatesModal(true)}
                  className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-800 hover:text-amber-950 bg-amber-50/90 hover:bg-amber-100/90 border border-amber-200/90 px-2 py-0.5 rounded-md transition-colors cursor-pointer shadow-2xs"
                >
                  <CalendarDaysIcon className="w-3.5 h-3.5 text-amber-600" />
                  <span>{approvedOvertimeWages.dates.length} Approved Days</span>
                  <span className="text-[9px] text-amber-600 underline">View</span>
                </button>
              </div>
            ) : (
              <p className="mt-0.5 text-[11px] text-neutral-400 font-medium">12h Overtime Compensation</p>
            )}
          </div>
        </div>
      </div>

      {/* Main Content Card */}
      <Card padding="none" className="border border-neutral-200/90 shadow-sm rounded-2xl bg-white">
        {/* Toolbar Header - Fully Responsive */}
        <div className="p-4 sm:p-5 border-b border-neutral-200 bg-neutral-50/60 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3 sm:gap-4 rounded-t-2xl">
          {/* Left: Active Month Title */}
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
            <h3 className="text-base sm:text-lg font-bold text-neutral-850 tracking-tight">
              {`${startDate.getDate()} ${startDate.toLocaleDateString("en-IN", { month: "short" })} - ${endDate.getDate()} ${endDate.toLocaleDateString("en-IN", { month: "short" })}, ${endDate.getFullYear()}`}
            </h3>
            {isLoading && (
              <span className="flex items-center text-xs text-neutral-400 gap-1">
                <ArrowPathIcon className="w-3.5 h-3.5 animate-spin" /> Syncing...
              </span>
            )}
          </div>

          {/* Right: Navigation Controls & Filters */}
          <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
            {/* Quick Actions */}
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  fetchMonthData();
                  window.dispatchEvent(new Event("refreshAttendance"));
                }}
                disabled={isLoading}
                title="Refresh attendance records & work mode from database"
                className="px-3 py-1.5 text-xs font-bold text-neutral-700 bg-white border border-neutral-200 rounded-xl hover:bg-neutral-50 shadow-xs transition-colors disabled:opacity-50 flex items-center gap-1.5"
              >
                <ArrowPathIcon className={`w-3.5 h-3.5 text-neutral-600 ${isLoading ? "animate-spin" : ""}`} />
                <span className="hidden sm:inline">Refresh</span>
              </button>

              <button
                onClick={handleTodayClick}
                className="px-3 py-1.5 text-xs font-bold text-neutral-700 bg-white border border-neutral-200 rounded-xl hover:bg-neutral-50 shadow-xs transition-colors"
              >
                Today
              </button>
            </div>

            {/* Month & Year Pickers */}
            <div className="flex items-center gap-1.5">
              <select
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(Number(e.target.value))}
                className="bg-white border border-neutral-200 rounded-xl px-2.5 sm:px-3 py-1.5 text-xs font-bold text-neutral-700 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 shadow-xs cursor-pointer"
              >
                {MONTH_NAMES.map((mName, idx) => (
                  <option key={idx + 1} value={idx + 1}>{mName}</option>
                ))}
              </select>

              <select
                value={selectedYear}
                onChange={(e) => setSelectedYear(Number(e.target.value))}
                className="bg-white border border-neutral-200 rounded-xl px-2.5 sm:px-3 py-1.5 text-xs font-bold text-neutral-700 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 shadow-xs cursor-pointer"
              >
                {[today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1].map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </div>

            {/* Status Filter */}
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="bg-white border border-neutral-200 rounded-xl px-2.5 sm:px-3 py-1.5 text-xs font-bold text-neutral-700 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 shadow-xs cursor-pointer"
            >
              <option value="All">All Status</option>
              <option value="Present">🟢 Present</option>
              <option value="Absent">🔴 Absent</option>
              <option value="Half Day">🟠 Half Day</option>
              <option value="Leave">🟣 Leave</option>
              <option value="Holiday">🔵 Holiday</option>
              <option value="Weekly Off">⚫ Weekly Off</option>
            </select>

            {/* View Switcher Toggle */}
            <div className="flex items-center bg-neutral-100 border border-neutral-200/60 p-1 rounded-xl text-xs font-bold shrink-0">
              <button
                onClick={() => setViewMode("calendar")}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all ${viewMode === "calendar"
                  ? "bg-white text-primary-500 shadow-xs border border-neutral-200/80 font-extrabold"
                  : "text-neutral-600 hover:text-neutral-900"
                  }`}
              >
                <CalendarIcon className="w-3.5 h-3.5" /> <span className="hidden sm:inline">Calendar View</span><span className="sm:hidden">Calendar</span>
              </button>
              <button
                onClick={() => setViewMode("grid")}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all ${viewMode === "grid"
                  ? "bg-white text-primary-500 shadow-xs border border-neutral-200/80 font-extrabold"
                  : "text-neutral-600 hover:text-neutral-900"
                  }`}
              >
                <ListBulletIcon className="w-3.5 h-3.5" /> <span className="hidden sm:inline">Grid View</span><span className="sm:hidden">Grid</span>
              </button>
            </div>
          </div>
        </div>

        {/* Mode 1: Calendar View */}
        {viewMode === "calendar" ? (
          isLoading ? (
            <div className="p-16 text-center text-neutral-500 flex flex-col items-center justify-center gap-3">
              <div className="w-8 h-8 border-3 border-teal-600 border-t-transparent rounded-full animate-spin" />
              <span className="text-sm font-bold text-neutral-700">Loading attendance & work records...</span>
              <span className="text-xs text-neutral-400">Fetching latest database records</span>
            </div>
          ) : (
          <div className="p-3 sm:p-5 w-full max-w-[1100px] mx-auto space-y-4 relative z-10 overflow-x-auto sm:overflow-visible">
            <div className="min-w-[620px]">
              {/* 7-Column Weekday Header */}
              <div className="grid grid-cols-7 gap-2 mb-2">
              {WEEKDAYS.map((wd) => (
                <div key={wd} className="py-2 text-center text-[12px] font-bold text-neutral-700 uppercase tracking-widest">
                  {wd}
                </div>
              ))}
            </div>

            {/* Calendar Grid Cells */}
            <div className="grid grid-cols-7 gap-2">
              {calendarCells.map((cell, idx) => {
                if (!cell) {
                  return (
                    <div key={`empty-${idx}`} className="min-h-[95px] h-full rounded-xl bg-transparent" />
                  );
                }

                // Color themes based on status
                let badgeClass = "bg-neutral-100 text-neutral-700 border-neutral-200";

                switch (cell.status) {
                  case "Present":
                    badgeClass = "bg-emerald-50 text-emerald-700 border-emerald-200";
                    break;
                  case "Absent":
                    badgeClass = "bg-rose-50 text-rose-700 border-rose-200";
                    break;
                  case "Half Day":
                    badgeClass = "bg-amber-50 text-amber-700 border-amber-200";
                    break;
                  case "Check-In":
                    badgeClass = "bg-teal-50 text-teal-750 border-teal-200";
                    break;
                  case "Leave":
                    badgeClass = "bg-primary-500/10 text-primary-500 border-primary-500/20";
                    break;
                  case "Holiday":
                    badgeClass = "bg-blue-50 text-blue-700 border-blue-200";
                    break;
                  case "Weekly Off":
                    badgeClass = "bg-neutral-50 text-neutral-600 border-neutral-200";
                    break;
                  case "Future":
                    badgeClass = "bg-white text-neutral-300 border-neutral-100";
                    break;
                  case "Not Joined":
                    badgeClass = "bg-neutral-105 text-neutral-500 border-neutral-205";
                    break;
                }

                const isClickableAbsent = isResolvablePayrollDate(cell.dateStr) &&
                  (cell.status === "Absent" || cell.status === "Half Day" || (cell.status === "Leave" && cell.halfDayDuration)) &&
                  (!cell.leaveType || cell.halfDayDuration) &&
                  (!cell.badgeLabel || !cell.badgeLabel.includes("Half Day Present")) &&
                  cell.dateStr <= todayKey;
                const isClickableWeekend = !isManager && isResolvablePayrollDate(cell.dateStr) &&
                  (cell.status === "Weekly Off" || cell.status === "Holiday" || cell.isWeeklyOff || cell.isCompanyHoliday) &&
                  (!cell.wagesStatus || cell.wagesStatus === "Rejected" || cell.wagesStatus === "Cancelled") &&
                  cell.dateStr <= todayKey;
                const isClickableRegularize = isResolvablePayrollDate(cell.dateStr) &&
                  cell.dateStr < todayKey &&
                  cell.status !== "Future" &&
                  cell.status !== "Not Joined" &&
                  cell.status !== "Present" &&
                  cell.status !== "Weekly Off" &&
                  cell.status !== "Holiday" &&
                  !cell.isWeeklyOff &&
                  !cell.isCompanyHoliday &&
                  !cell.wagesStatus &&
                  (!cell.leaveType || cell.halfDayDuration) &&
                  (!cell.badgeLabel || (!cell.badgeLabel.includes("Half Day Present") && !cell.badgeLabel.includes("Pending Reg")));
                const isClickablePresent = !isManager && (cell.status === "Present" || cell.badgeLabel?.includes("Present"));
                const isClickable = isClickableAbsent || isClickableWeekend || isClickableRegularize || isClickablePresent;
                return (
                  <div
                    key={cell.dateStr}
                    onClick={() => isClickable && handleCellClick(cell)}
                    className={`min-h-[95px] h-full p-2 flex flex-col justify-between rounded-xl border relative group transition-all duration-200 hover:z-50 ${isClickable
                      ? `cursor-pointer hover:shadow-md active:scale-95 ${isClickableAbsent ? "hover:border-rose-450" : "hover:border-primary-400"
                      }`
                      : "cursor-default"
                      } ${cell.isToday
                        ? "border-primary-500 shadow-sm bg-white"
                        : cell.status === "Future" || cell.status === "Not Joined"
                          ? "border-neutral-200 bg-neutral-50/40"
                          : "border-neutral-300 bg-white hover:border-neutral-400 hover:shadow-sm"
                      }`}
                  >
                    {/* Top Row: Date Number & WFH indicator */}
                    <div className="flex justify-between items-center w-full">
                      <span className={`text-[12px] font-bold flex items-center justify-center rounded-full ${cell.isToday
                        ? "bg-primary-500 text-white w-6 h-6 shadow-sm"
                        : cell.status === "Future" || cell.status === "Not Joined"
                          ? "text-neutral-400"
                          : "text-neutral-900"
                        }`}>
                        {cell.dayNum}
                      </span>
                      {cell.is_wfh && (
                        <span
                          title="Work From Home (Approved WFH)"
                          className="inline-flex items-center justify-center bg-blue-50 text-blue-600 p-0.5 rounded border border-blue-200 shadow-2xs"
                        >
                          <HomeIcon className="w-3 h-3" />
                        </span>
                      )}
                    </div>

                    {/* Status Tag */}
                    {cell.status !== "Future" && (
                      <div className="mt-1 w-full flex flex-col gap-1 justify-start">
                        {(cell.badgeLabel || cell.status).split(" & ").map((part, idx) => {
                          let pClass = badgeClass;
                          if (part.includes("Half Day Present")) pClass = "bg-emerald-50 text-emerald-700 border-emerald-200";
                          else if (part.includes("Pending Reg")) pClass = "bg-amber-50 text-amber-700 border-amber-200";
                          else if (part.includes("Half Day Absent") || part.includes("Loss of Pay") || part.includes("LOP")) pClass = "bg-rose-50 text-rose-700 border-rose-200";
                          else if (part.includes("Check-In")) pClass = "bg-teal-50 text-teal-750 border-teal-200";
                          else if ((cell.badgeLabel || "").includes(" & ")) pClass = "bg-primary-500/10 text-primary-500 border-primary-500/20";
                          else if (part.includes("Loss of Pay") || part.includes("LOP")) pClass = "bg-rose-50 text-rose-700 border-rose-200"; // Fallback for no ampersand

                          // override halfDayDuration logic since we split badgeLabel
                          const displayText = (cell.halfDayDuration && !cell.badgeLabel?.includes("&"))
                            ? (cell.leaveType || "Leave")
                            : part;

                          return (
                            <div key={idx} className={`text-[10px] font-bold px-2 py-0.5 rounded-md border flex items-center gap-1.5 w-full ${pClass}`}>
                              <div className={`w-1.5 h-1.5 rounded-full shrink-0 ${pClass.includes("emerald") ? "bg-emerald-500" : pClass.includes("teal") ? "bg-teal-500" : pClass.includes("rose") ? "bg-rose-500" : pClass.includes("amber") ? "bg-amber-500" : pClass.includes("blue") ? "bg-blue-500" : pClass.includes("primary") ? "bg-primary-500" : "bg-neutral-400"}`}></div>
                              <span className="truncate">
                                {displayText}
                                {idx === 0 && cell.wagesStatus && (cell.isWeeklyOff || cell.isCompanyHoliday || cell.status === "Weekly Off" || cell.status === "Holiday") && " (Wages)"}
                              </span>
                            </div>
                          );
                        })}
                        {cell.used_weekly_grace && (
                          <div title="Weekly 15m grace period applied" className={`text-[10px] font-bold px-2 py-0.5 rounded-md border flex items-center gap-1.5 w-full bg-indigo-50 text-indigo-700 border-indigo-200 cursor-help`}>
                            <span className="truncate">ℹ️ 15m Grace</span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Advanced Light Theme Hover Card Tooltip */}
                    {cell.status !== "Future" && (() => {
                      const isTopRow = idx < 7;
                      const colIdx = idx % 7;
                      const horizontalPos = colIdx === 0
                        ? "left-0 translate-x-0"
                        : colIdx === 6
                        ? "right-0 translate-x-0"
                        : "left-1/2 -translate-x-1/2";
                      const tailHorizontalPos = colIdx === 0
                        ? "left-6 -translate-x-1/2"
                        : colIdx === 6
                        ? "right-6 translate-x-1/2"
                        : "left-1/2 -translate-x-1/2";

                      return (
                        <div
                          className={`pointer-events-none opacity-0 group-hover:opacity-100 transition-all duration-200 scale-95 group-hover:scale-100 absolute w-64 bg-white text-neutral-800 rounded-2xl p-4 shadow-[0_12px_36px_rgba(0,0,0,0.18)] border border-neutral-200 z-[100] ${
                            isTopRow
                              ? `top-[calc(100%+8px)] ${horizontalPos}`
                              : `bottom-[calc(100%+8px)] ${horizontalPos}`
                          }`}
                        >
                          {/* Tooltip Tail */}
                          {isTopRow ? (
                            <div className={`absolute -top-2 ${tailHorizontalPos} w-3.5 h-3.5 bg-white rotate-45 border-l border-t border-neutral-200`} />
                          ) : (
                            <div className={`absolute -bottom-2 ${tailHorizontalPos} w-3.5 h-3.5 bg-white rotate-45 border-r border-b border-neutral-200`} />
                          )}

                          {/* Header */}
                          <div className="flex items-center justify-between pb-3 border-b border-neutral-100 mb-3">
                            <div>
                              <h5 className="text-[13px] font-extrabold text-neutral-800">
                                {parseInt(cell.dateStr.split('-')[2])} {MONTH_NAMES[parseInt(cell.dateStr.split('-')[1]) - 1]} {cell.dateStr.split('-')[0]}
                              </h5>
                              <p className="text-[10px] text-neutral-500 font-semibold uppercase tracking-wider mt-0.5">{cell.fullDayName}</p>
                            </div>

                          <div className="flex flex-col gap-1 items-end">
                            {(cell.badgeLabel || cell.status).split(" & ").map((part, idx) => {
                              let pClass = badgeClass;
                              if (part.includes("Half Day Present")) pClass = "bg-emerald-50 text-emerald-700 border-emerald-200";
                              else if (part.includes("Half Day Absent") || part.includes("Loss of Pay") || part.includes("LOP")) pClass = "bg-rose-50 text-rose-700 border-rose-200";
                              else if (part.includes("Check-In")) pClass = "bg-teal-50 text-teal-750 border-teal-200";
                              else if ((cell.badgeLabel || "").includes(" & ")) pClass = "bg-primary-500/10 text-primary-500 border-primary-500/20";
                              else if (part.includes("Loss of Pay") || part.includes("LOP")) pClass = "bg-rose-50 text-rose-700 border-rose-200"; // Fallback
                              return (
                                <span key={idx} className={`text-[10px] font-extrabold px-2 py-1 border rounded-lg ${pClass}`}>
                                  {part}
                                  {idx === 0 && cell.wagesStatus && (cell.isWeeklyOff || cell.isCompanyHoliday || cell.status === "Weekly Off" || cell.status === "Holiday") && " (Wages)"}
                                </span>
                              );
                            })}
                            {cell.used_weekly_grace && (
                              <span className={`text-[10px] font-extrabold px-2 py-1 border rounded-lg bg-indigo-50 text-indigo-700 border-indigo-200`}>
                                ℹ️ 15m Grace
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Details Breakdown */}
                        {cell.wagesStatus && (cell.isWeeklyOff || cell.isCompanyHoliday || cell.status === "Weekly Off" || cell.status === "Holiday") && (
                          <div className="space-y-1 bg-amber-50 p-2.5 rounded-xl border border-amber-200 text-amber-700 mb-3">
                            <span className="text-[9px] uppercase font-bold text-amber-500 block">One Day Wages</span>
                            <p className="font-extrabold text-[12px]">
                              Status: {cell.wagesStatus}
                            </p>
                          </div>
                        )}
                        {cell.rawPermissionRecords && cell.rawPermissionRecords.length > 0 && cell.rawPermissionRecords.map((perm: any, pIdx: number) => (
                          <div key={pIdx} className="space-y-1 bg-purple-50 p-2.5 rounded-xl border border-purple-200 text-purple-700 mb-3">
                            <span className="text-[9px] uppercase font-bold text-purple-500 block">Approved Permission</span>
                            {perm.from_time && perm.to_time ? (
                              <p className="font-extrabold text-[12px]">
                                {perm.from_time.substring(0, 5)} - {perm.to_time.substring(0, 5)}
                              </p>
                            ) : (
                              <p className="font-extrabold text-[12px]">Approved (No Time Specified)</p>
                            )}
                            {perm.reason && (
                              <p className="text-[10px] text-purple-600 font-semibold mt-0.5">
                                Reason: {perm.reason}
                              </p>
                            )}
                          </div>
                        ))}

                        {cell.status === "Present" || cell.status === "Half Day" || cell.status === "Check-In" ? (
                          <div className="space-y-3">
                            <div className="grid grid-cols-2 gap-2 bg-neutral-50 p-2.5 rounded-xl border border-neutral-100">
                              <div>
                                <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-In</span>
                                <span className="font-extrabold text-emerald-600 text-[12px]">{cell.checkIn}</span>
                              </div>
                              <div>
                                <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-Out</span>
                                <span className="font-extrabold text-primary-500 text-[12px]">{cell.checkOut}</span>
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-2 bg-neutral-50 p-2.5 rounded-xl border border-neutral-100">
                              <div>
                                <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Lunch Break</span>
                                <span className="font-extrabold text-neutral-700 text-[12px]">{cell.lunchMinutes} mins</span>
                              </div>
                              <div>
                                <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Tea Break</span>
                                <span className="font-extrabold text-neutral-700 text-[12px]">{cell.teaMinutes} mins</span>
                              </div>
                            </div>
                            <div className="flex justify-between items-center px-1">
                              <span className="text-[11px] text-neutral-500 font-bold">Total Hours</span>
                              <span className="text-[12px] font-extrabold text-neutral-700 bg-neutral-100 px-2 py-0.5 rounded-md">
                                {formatHoursMinutes(cell.workingHours + ((cell.lunchMinutes || 0) + (cell.teaMinutes || 0)) / 60)}
                              </span>
                            </div>

                            {/* Show breakdown of actual work hours and permission hours if present */}
                            {cell.rawPermissionRecords && cell.rawPermissionRecords.length > 0 && cell.rawPermissionRecords.some((p:any) => p.from_time && p.to_time) ? (
                              <>
                                <div className="flex justify-between items-center px-1">
                                  <span className="text-[11px] text-neutral-500 font-bold">Actual Work Hours</span>
                                  <span className="text-[12px] font-extrabold text-neutral-700 bg-neutral-100 px-2 py-0.5 rounded-md">
                                    {formatHoursMinutes(cell.baseWorkingHours ?? cell.workingHours)}
                                  </span>
                                </div>
                                {(() => {
                                  let totalPermMins = 0;
                                  cell.rawPermissionRecords.forEach((p:any) => {
                                    if (p.from_time && p.to_time) {
                                      const [fH, fM] = p.from_time.split(":");
                                      const [tH, tM] = p.to_time.split(":");
                                      totalPermMins += Math.max(0, (parseInt(tH) * 60 + parseInt(tM)) - (parseInt(fH) * 60 + parseInt(fM)));
                                    }
                                  });
                                  if (totalPermMins > 0) {
                                    return (
                                      <div className="flex justify-between items-center px-1 text-purple-600">
                                        <span className="text-[11px] font-bold">Permission Hours</span>
                                        <span className="text-[12px] font-extrabold bg-purple-50 px-2 py-0.5 rounded-md border border-purple-100">
                                          +{formatHoursMinutes(totalPermMins / 60)}
                                        </span>
                                      </div>
                                    );
                                  }
                                  return null;
                                })()}
                              </>
                            ) : null}

                            <div className="flex justify-between items-center px-1 gap-2">
                              <span className="text-[11px] text-neutral-500 font-bold whitespace-nowrap">Total Working Hours</span>
                              <span className="text-[12px] font-extrabold text-primary-500 bg-primary-500/10 px-2.5 py-1 rounded-md whitespace-nowrap inline-flex items-center gap-1">
                                <span>{cell.workingHoursFormatted}</span>
                                {((cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes) > 0) && (
                                  <span className="text-[10px] font-bold text-teal-600 bg-white/80 px-1 py-0.2 rounded border border-teal-200/80" title="Manager added minutes">
                                    (+{cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes}m)
                                  </span>
                                )}
                              </span>
                            </div>
                            {cell.overtime && cell.overtime !== "00:00" && cell.overtime !== "0h" && cell.overtime !== "0.0h" && (
                              <div className="flex justify-between items-center px-1">
                                <span className="text-[11px] text-neutral-500 font-bold">Overtime</span>
                                <span className="font-bold text-emerald-600 text-[11px]">+{cell.overtime}</span>
                              </div>
                            )}
                            {cell.rawAttendanceRecord?.remarks && (
                              <div className="bg-amber-50/80 p-2.5 rounded-xl border border-amber-200/80 mt-2 text-[11px]">
                                <span className="text-[9px] uppercase font-extrabold text-amber-700 block mb-0.5">📝 Edit Reason / Remark</span>
                                <span className="font-semibold text-neutral-800 block text-[11px] leading-snug">{cell.rawAttendanceRecord.remarks}</span>
                              </div>
                            )}
                            {((cell.rawAttendanceRecord?.check_in_ip) || (cell.rawAttendanceRecord?.check_out_ip)) && (
                              <div className="grid grid-cols-2 gap-2 bg-neutral-50 p-2.5 rounded-xl border border-neutral-100 mt-2 text-[10px]">
                                <div>
                                  <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">In IP</span>
                                  <span className="font-extrabold text-neutral-600 truncate block" title={cell.rawAttendanceRecord.check_in_ip}>{cell.rawAttendanceRecord.check_in_ip || "-"}</span>
                                </div>
                                <div>
                                  <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Out IP</span>
                                  <span className="font-extrabold text-neutral-600 truncate block" title={cell.rawAttendanceRecord.check_out_ip}>{cell.rawAttendanceRecord.check_out_ip || "-"}</span>
                                </div>
                              </div>
                            )}
                          </div>
                        ) : cell.status === "Holiday" ? (
                          <div className="space-y-3">
                            <div className="space-y-1 bg-blue-50/50 p-3 rounded-xl border border-blue-100 text-blue-900">
                              <span className="text-[10px] uppercase font-bold text-blue-500 block">Company Holiday</span>
                              <p className="font-bold text-[13px] text-blue-800">{cell.holidayName}</p>
                            </div>
                            {cell.checkIn !== "-" && cell.checkIn !== "" && (
                              <div className="space-y-2">
                                <div className="grid grid-cols-2 gap-2 bg-neutral-50 p-2.5 rounded-xl border border-neutral-100">
                                  <div>
                                    <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-In</span>
                                    <span className="font-extrabold text-emerald-600 text-[12px]">{cell.checkIn}</span>
                                  </div>
                                  <div>
                                    <span className="font-extrabold text-primary-500 text-[12px]">{cell.checkOut}</span>
                                  </div>
                                </div>
                                <div className="flex justify-between items-center px-1 gap-2">
                                  <span className="text-[11px] text-neutral-500 font-bold whitespace-nowrap">Total Working Hours</span>
                                  <span className="text-[12px] font-extrabold text-primary-500 bg-primary-500/10 px-2.5 py-1 rounded-md whitespace-nowrap inline-flex items-center gap-1">
                                    <span>{cell.workingHoursFormatted}</span>
                                    {((cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes) > 0) && (
                                      <span className="text-[10px] font-bold text-teal-600 bg-white/80 px-1 py-0.2 rounded border border-teal-200/80" title="Manager added minutes">
                                        (+{cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes}m)
                                      </span>
                                    )}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        ) : cell.status === "Leave" ? (
                          <div className="space-y-3">
                            <div className="space-y-1 bg-primary-500/10 p-3 rounded-xl border border-primary-500/20 text-primary-500">
                              <span className="text-[10px] uppercase font-bold text-primary-500 block">Approved Leave</span>
                              <p className="font-bold text-[13px] text-primary-500">{cell.leaveType}</p>
                              {(() => {
                                const isHalf = cell.rawLeaveRecord?.total_days != null && Number(cell.rawLeaveRecord?.total_days) <= 0.5;
                                if (isHalf) {
                                  const isFirst = cell.leaveReason?.includes("First Half") || cell.rawLeaveRecord?.from_time?.startsWith("09:00");
                                  const isSecond = cell.leaveReason?.includes("Second Half") || cell.rawLeaveRecord?.from_time?.startsWith("13:30");
                                  const timeString = cell.rawLeaveRecord?.from_time && cell.rawLeaveRecord?.to_time
                                    ? ` (${cell.rawLeaveRecord.from_time.substring(0, 5)} - ${cell.rawLeaveRecord.to_time.substring(0, 5)})`
                                    : "";
                                  return (
                                    <span className="text-[10px] font-bold block mt-1">
                                      Session: {isFirst ? "First Half" : isSecond ? "Second Half" : "Half Day"}{timeString}
                                    </span>
                                  );
                                }
                                return null;
                              })()}
                            </div>
                            {cell.checkIn !== "-" && cell.checkIn !== "" && (
                              <div className="space-y-2">
                                <div className="grid grid-cols-2 gap-2 bg-neutral-50 p-2.5 rounded-xl border border-neutral-100">
                                  <div>
                                    <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-In</span>
                                    <span className="font-extrabold text-emerald-600 text-[12px]">{cell.checkIn}</span>
                                  </div>
                                  <div>
                                    <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-Out</span>
                                    <span className="font-extrabold text-primary-500 text-[12px]">{cell.checkOut}</span>
                                  </div>
                                </div>
                                <div className="flex justify-between items-center px-1 gap-2">
                                  <span className="text-[11px] text-neutral-500 font-bold whitespace-nowrap">Total Working Hours</span>
                                  <span className="text-[12px] font-extrabold text-primary-500 bg-primary-500/10 px-2.5 py-1 rounded-md whitespace-nowrap inline-flex items-center gap-1">
                                    <span>{cell.workingHoursFormatted}</span>
                                    {((cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes) > 0) && (
                                      <span className="text-[10px] font-bold text-teal-600 bg-white/80 px-1 py-0.2 rounded border border-teal-200/80" title="Manager added minutes">
                                        (+{cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes}m)
                                      </span>
                                    )}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        ) : cell.status === "Weekly Off" ? (
                          <div className="space-y-3">
                            <div className="text-[12px] text-neutral-500 text-center py-3 bg-neutral-50 rounded-xl font-bold border border-neutral-100">
                              Week Off ({cell.fullDayName})
                            </div>
                            {cell.checkIn !== "-" && cell.checkIn !== "" && (
                              <div className="space-y-2">
                                <div className="grid grid-cols-2 gap-2 bg-neutral-50 p-2.5 rounded-xl border border-neutral-100">
                                  <div>
                                    <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-In</span>
                                    <span className="font-extrabold text-emerald-600 text-[12px]">{cell.checkIn}</span>
                                  </div>
                                  <div>
                                    <span className="text-[9px] uppercase font-bold text-neutral-400 block mb-0.5">Check-Out</span>
                                    <span className="font-extrabold text-primary-500 text-[12px]">{cell.checkOut}</span>
                                  </div>
                                </div>
                                <div className="flex justify-between items-center px-1 gap-2">
                                  <span className="text-[11px] text-neutral-500 font-bold whitespace-nowrap">Total Working Hours</span>
                                  <span className="text-[12px] font-extrabold text-primary-500 bg-primary-500/10 px-2.5 py-1 rounded-md whitespace-nowrap inline-flex items-center gap-1">
                                    <span>{cell.workingHoursFormatted}</span>
                                    {((cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes) > 0) && (
                                      <span className="text-[10px] font-bold text-teal-600 bg-white/80 px-1 py-0.2 rounded border border-teal-200/80" title="Manager added minutes">
                                        (+{cell.rawAttendanceRecord?.added_minutes || cell.rawAttendanceRecord?.addedMinutes}m)
                                      </span>
                                    )}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        ) : cell.status === "Not Joined" ? (
                          <div className="space-y-3">
                            <div className="text-[12px] text-neutral-500 text-center py-3 bg-neutral-50 rounded-xl font-bold border border-neutral-100">
                              Not Joined (Prior to Joining Date)
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1 bg-rose-50/50 p-3 rounded-xl border border-rose-100 text-rose-900">
                            <span className="text-[10px] uppercase font-bold text-rose-500 block">Absent</span>
                            <p className="font-bold text-[12px] text-rose-700">No Check-In Record • 0h</p>
                          </div>
                        )}
                      </div>
                    );})()}
                  </div>
                );
              })}
            </div>

            {/* Bottom Legend */}
            <div className="flex flex-wrap items-center justify-center gap-6 text-[11px] font-bold text-neutral-500 pt-5 mt-2 border-t border-neutral-100">
              <span className="flex items-center gap-1.5"><div className="w-2.5 h-2.5 rounded-full bg-emerald-500"></div> Present</span>
              <span className="flex items-center gap-1.5"><div className="w-2.5 h-2.5 rounded-full bg-rose-500"></div> Absent</span>
              <span className="flex items-center gap-1.5"><div className="w-2.5 h-2.5 rounded-full bg-amber-500"></div> Half Day</span>
              <span className="flex items-center gap-1.5"><div className="w-2.5 h-2.5 rounded-full bg-primary-500"></div> Leave</span>
              <span className="flex items-center gap-1.5"><div className="w-2.5 h-2.5 rounded-full bg-blue-500"></div> Holiday</span>
              <span className="flex items-center gap-1.5"><div className="w-2.5 h-2.5 rounded-full bg-neutral-400"></div> Weekly Off</span>
              <span className="flex items-center gap-1.5"><div className="w-3 h-3 rounded-full bg-white border-2 border-primary-500"></div> Today</span>
            </div>
          </div>
        </div>
          )
        ) : (
          /* Mode 2: Grid View */
          <div className="overflow-x-auto overflow-y-auto max-h-[600px] scrollbar-thin scrollbar-thumb-neutral-300">
            <table className="w-full text-left border-collapse min-w-[1050px]">
              <thead className="sticky top-0 z-20 bg-white shadow-xs">
                {/* Group Headers */}
                <tr className="border-b border-neutral-300 text-neutral-500 text-[10px] font-extrabold uppercase tracking-widest bg-neutral-50/40">
                  <th rowSpan={2} className="p-3 pl-6 border-r border-neutral-300 text-left">Date</th>
                  <th rowSpan={2} className="p-3 border-r border-neutral-300 text-left">Day</th>

                  <th colSpan={7} className="p-2.5 text-center border-r-2 border-b-2 border-blue-500 bg-blue-100/60 text-blue-900 text-[11px] font-black tracking-wider">
                    Web Site Entry
                  </th>

                  <th colSpan={3} className="p-2.5 text-center border-r-2 border-b-2 border-purple-500 bg-purple-100/60 text-purple-900 text-[11px] font-black tracking-wider">
                    Biometric Card Entry
                  </th>

                  <th rowSpan={2} className="p-3 border-r border-neutral-300 text-center min-w-[160px]">Status</th>
                  <th rowSpan={2} className="p-3 border-r border-neutral-300 text-left">Shift</th>
                  <th rowSpan={2} className="p-3 text-center pr-6">Overtime</th>
                </tr>
                {/* Sub Headers */}
                <tr className="border-b border-neutral-300 text-[10px] font-extrabold uppercase tracking-wider bg-white">
                  {/* Web Site Entry columns */}
                  <th className="p-2 text-center text-blue-800 bg-blue-50/70 border-r border-blue-300">Check-In</th>
                  <th className="p-2 text-center text-blue-800 bg-blue-50/70 border-r border-blue-300">Check-Out</th>
                  <th className="p-2 text-center text-blue-800 bg-blue-50/70 border-r border-blue-300 whitespace-nowrap">Break (L/T)</th>
                  <th className="p-2 text-center text-blue-800 bg-blue-50/70 border-r border-blue-300">Permission</th>
                  <th className="p-2 text-center text-blue-800 bg-blue-50/70 border-r border-blue-300">Presence Adjustment</th>
                  <th className="p-2 text-center text-blue-800 bg-blue-50/70 border-r border-blue-300">Working Hours</th>
                  <th className="p-2 text-center text-blue-900 bg-blue-100/70 border-r-2 border-blue-500 font-extrabold">Total Hours</th>
                  {/* Biometric Card Entry columns */}
                  <th className="p-2 text-center text-purple-800 bg-purple-50/70 border-r border-purple-300">Check-In</th>
                  <th className="p-2 text-center text-purple-800 bg-purple-50/70 border-r border-purple-300">Check-Out</th>
                  <th className="p-2 text-center text-purple-900 bg-purple-100/70 border-r-2 border-purple-500 font-extrabold">Hours</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-300 text-xs font-semibold text-neutral-700 bg-white">
                {isLoading ? (
                  <tr>
                    <td colSpan={12} className="p-14 text-center text-neutral-500 bg-neutral-50/20">
                      <div className="flex flex-col items-center justify-center gap-3">
                        <div className="w-8 h-8 border-3 border-teal-600 border-t-transparent rounded-full animate-spin" />
                        <span className="text-sm font-bold text-neutral-700">Loading attendance & work records...</span>
                        <span className="text-xs text-neutral-400">Fetching latest database records</span>
                      </div>
                    </td>
                  </tr>
                ) : filteredGridDays.length === 0 ? (
                  <tr>
                    <td colSpan={12} className="p-10 text-center text-neutral-400 font-semibold bg-neutral-50/20">
                      No attendance records matching status filter "{statusFilter}".
                    </td>
                  </tr>
                ) : (
                  filteredGridDays.map((dayObj) => (
                    <tr
                      key={dayObj.dateStr}
                      className="hover:bg-primary-500/5 transition-colors border-b border-neutral-300"
                    >
                      <td className="p-3 pl-6 font-bold text-neutral-900 border-r border-neutral-300">
                        <div className="inline-flex items-center gap-1.5">
                          <span>{formatDateStr(dayObj.dateStr)}</span>
                          {dayObj.is_wfh && (
                            <span
                              title="Work From Home (Approved WFH)"
                              className="inline-flex items-center justify-center bg-blue-50 text-blue-600 p-0.5 rounded border border-blue-200 shadow-2xs"
                            >
                              <HomeIcon className="w-3.5 h-3.5" />
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="p-3 text-neutral-500 border-r border-neutral-300 font-bold">{dayObj.dayName}</td>

                      {/* Web Site Entry */}
                      {!(dayObj.checkIn && dayObj.checkIn !== "-" && dayObj.checkIn !== "—" && dayObj.checkOut && dayObj.checkOut !== "-" && dayObj.checkOut !== "—") ? (
                        <>
                          <td
                            onClick={() => {
                              if (dayObj.dateStr < todayKey && dayObj.status !== "Present" && !dayObj.leaveType) {
                                setRegularizingCell(dayObj);
                              }
                            }}
                            title={dayObj.dateStr < todayKey && dayObj.status !== "Present" && !dayObj.leaveType ? "Click to request time adjustment" : undefined}
                            className={`p-3 text-center text-neutral-800 font-bold bg-blue-50/70 border-r border-blue-300 transition-all ${dayObj.dateStr < todayKey && dayObj.status !== "Present" && !dayObj.leaveType
                              ? "cursor-pointer hover:bg-cyan-50/50 hover:text-cyan-750 underline decoration-dotted decoration-cyan-500/60"
                              : ""
                              }`}
                          >
                            {dayObj.checkIn}
                          </td>
                          <td
                            onClick={() => {
                              if (dayObj.dateStr < todayKey && dayObj.status !== "Present" && !dayObj.leaveType) {
                                setRegularizingCell(dayObj);
                              }
                            }}
                            title={dayObj.dateStr < todayKey && dayObj.status !== "Present" && !dayObj.leaveType ? "Click to request time adjustment" : undefined}
                            className={`p-3 text-center text-neutral-800 font-bold bg-blue-50/70 border-r border-blue-300 transition-all ${dayObj.dateStr < todayKey && dayObj.status !== "Present" && !dayObj.leaveType
                              ? "cursor-pointer hover:bg-cyan-50/50 hover:text-cyan-750 underline decoration-dotted decoration-cyan-500/60"
                              : ""
                              }`}
                          >
                            {dayObj.checkOut}
                          </td>
                        </>
                      ) : (
                        <>
                          <td className="p-3 text-center text-neutral-800 font-bold bg-blue-50/70 border-r border-blue-300">
                            {dayObj.checkIn}
                          </td>
                          <td className="p-3 text-center text-neutral-800 font-bold bg-blue-50/70 border-r border-blue-300">
                            {dayObj.checkOut}
                          </td>
                        </>
                      )}
                      <td className="p-3 text-center font-bold text-neutral-600 bg-blue-50/70 border-r border-blue-300">
                        {(dayObj.lunchMinutes || dayObj.teaMinutes) ? `${dayObj.lunchMinutes}m / ${dayObj.teaMinutes}m` : "0 min"}
                      </td>
                      <td className="p-3 text-center font-bold text-neutral-600 bg-blue-50/70 border-r border-blue-300">
                        {dayObj.permissionHours && dayObj.permissionHours > 0 ? (
                          <span className="cursor-pointer" title={dayObj.permissionLabel}>
                            {dayObj.permissionHours} hr{dayObj.permissionHours !== 1 ? "s" : ""}
                          </span>
                        ) : "—"}
                      </td>
                      <td className="p-3 text-center font-bold text-neutral-600 bg-blue-50/70 border-r border-blue-300">
                        {dayObj.addedMinutes ? `+${dayObj.addedMinutes} min` : "—"}
                      </td>
                      <td className="p-3 text-center text-blue-800 font-black bg-blue-50/70 border-r border-blue-300">
                        {(dayObj.checkIn !== "-" && dayObj.checkOut !== "-") ? dayObj.workingHoursFormatted : "—"}
                      </td>
                      <td className="p-3 text-center text-blue-900 font-black border-r-2 border-blue-500 bg-blue-100/70">
                        {(dayObj.checkIn !== "-" && dayObj.checkOut !== "-") ? (dayObj.totalHoursFormatted || "—") : "—"}
                      </td>

                      {/* Biometric Card Entry */}
                      <td className="p-3 text-center text-neutral-800 font-bold bg-purple-50/70 border-r border-purple-300">{dayObj.cardCheckIn || "-"}</td>
                      <td className="p-3 text-center text-neutral-800 font-bold bg-purple-50/70 border-r border-purple-300">{dayObj.cardCheckOut || "-"}</td>
                      <td className="p-3 text-center text-purple-900 font-black border-r-2 border-purple-500 bg-purple-100/70">
                        {(dayObj.cardCheckIn !== "-" && dayObj.cardCheckOut !== "-") ? formatHoursMinutes(dayObj.cardWorkingHours || 0) : "—"}
                      </td>

                      {/* Status */}
                      <td
                        onClick={() => {
                          const isResolvable = isResolvablePayrollDate(dayObj.dateStr);
                          const isClickableAbsent = isResolvable &&
                            (dayObj.status === "Absent" || dayObj.status === "Half Day" || (dayObj.status === "Leave" && dayObj.halfDayDuration)) &&
                            (!dayObj.leaveType || dayObj.halfDayDuration) &&
                            (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg"))) &&
                            dayObj.dateStr <= todayKey;
                          const isClickableWeekend = !isManager && isResolvable &&
                            (dayObj.status === "Weekly Off" || dayObj.status === "Holiday" || dayObj.isWeeklyOff || dayObj.isCompanyHoliday) &&
                            (!dayObj.wagesStatus || dayObj.wagesStatus === "Rejected" || dayObj.wagesStatus === "Cancelled") &&
                            dayObj.dateStr <= todayKey;
                          const isClickableRegularize = isResolvable &&
                            dayObj.dateStr < todayKey &&
                            dayObj.status !== "Future" &&
                            dayObj.status !== "Not Joined" &&
                            dayObj.status !== "Present" &&
                            dayObj.status !== "Weekly Off" &&
                            dayObj.status !== "Holiday" &&
                            !dayObj.isWeeklyOff &&
                            !dayObj.isCompanyHoliday &&
                            !dayObj.wagesStatus &&
                            (!dayObj.leaveType || dayObj.halfDayDuration) &&
                            (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg")));
                          const isClickablePresent = !isManager && (dayObj.status === "Present" || dayObj.badgeLabel?.includes("Present"));
                          if (isClickableAbsent || isClickableWeekend || isClickableRegularize || isClickablePresent) {
                            handleCellClick(dayObj);
                          }
                        }}
                        title={
                          (() => {
                            const isResolvable = isResolvablePayrollDate(dayObj.dateStr);
                            const isClickableAbsent = isResolvable &&
                              (dayObj.status === "Absent" || dayObj.status === "Half Day" || (dayObj.status === "Leave" && dayObj.halfDayDuration)) &&
                              (!dayObj.leaveType || dayObj.halfDayDuration) &&
                              (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg"))) &&
                              dayObj.dateStr <= todayKey;
                            const isClickableWeekend = !isManager && isResolvable &&
                              (dayObj.status === "Weekly Off" || dayObj.status === "Holiday" || ((dayObj.isWeeklyOff || dayObj.isCompanyHoliday) && !dayObj.wagesStatus)) &&
                              dayObj.dateStr <= todayKey;
                            const isClickableRegularize = isResolvable && dayObj.dateStr < todayKey && dayObj.status !== "Future" && dayObj.status !== "Not Joined" && dayObj.status !== "Present" && (!dayObj.leaveType || dayObj.halfDayDuration) && (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg")));
                            const isClickablePresent = !isManager && (dayObj.status === "Present" || dayObj.badgeLabel?.includes("Present"));
                            if (isClickableAbsent) return "Click to apply leave / regularize absent day";
                            if (isClickableWeekend) return "Click to request wages for non-working day";
                            if (isClickableRegularize) return "Click to regularize attendance";
                            if (isClickablePresent) return "Click to check 12h Overtime Compensation (ODW)";
                            return undefined;
                          })()
                        }
                        className={
                          (() => {
                            const isResolvable = isResolvablePayrollDate(dayObj.dateStr);
                            const isClickableAbsent = isResolvable &&
                              (dayObj.status === "Absent" || dayObj.status === "Half Day" || (dayObj.status === "Leave" && dayObj.halfDayDuration)) &&
                              (!dayObj.leaveType || dayObj.halfDayDuration) &&
                              (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg"))) &&
                              dayObj.dateStr <= todayKey;
                            const isClickableWeekend = !isManager && isResolvable &&
                              (dayObj.status === "Weekly Off" || dayObj.status === "Holiday" || ((dayObj.isWeeklyOff || dayObj.isCompanyHoliday) && !dayObj.wagesStatus)) &&
                              dayObj.dateStr <= todayKey;
                            const isClickableRegularize = isResolvable && dayObj.dateStr < todayKey && dayObj.status !== "Future" && dayObj.status !== "Not Joined" && dayObj.status !== "Present" && (!dayObj.leaveType || dayObj.halfDayDuration) && (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg")));
                            const isClickablePresent = !isManager && (dayObj.status === "Present" || dayObj.badgeLabel?.includes("Present"));
                            const isClickable = isClickableAbsent || isClickableWeekend || isClickableRegularize || isClickablePresent;
                            return `p-3 text-center border-r border-neutral-300 transition-colors ${isClickable ? "cursor-pointer hover:bg-neutral-50" : ""
                              }`;
                          })()
                        }
                      >
                        <div className="flex flex-col items-center gap-1.5 justify-center">
                          {(() => {
                            const isResolvable = isResolvablePayrollDate(dayObj.dateStr);
                            const isClickableAbsent = isResolvable &&
                              (dayObj.status === "Absent" || dayObj.status === "Half Day" || (dayObj.status === "Leave" && dayObj.halfDayDuration)) &&
                              (!dayObj.leaveType || dayObj.halfDayDuration) &&
                              (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg"))) &&
                              dayObj.dateStr <= todayKey;
                            const isClickableWeekend = !isManager && isResolvable &&
                              (dayObj.status === "Weekly Off" || dayObj.status === "Holiday") &&
                              dayObj.dateStr <= todayKey;
                            const isClickableRegularize = isResolvable && dayObj.dateStr < todayKey && dayObj.status !== "Future" && dayObj.status !== "Not Joined" && dayObj.status !== "Present" && (!dayObj.leaveType || dayObj.halfDayDuration) && (!dayObj.badgeLabel || (!dayObj.badgeLabel.includes("Half Day Present") && !dayObj.badgeLabel.includes("Pending Reg")));
                            const isClickablePresent = !isManager && (dayObj.status === "Present" || dayObj.badgeLabel?.includes("Present"));
                            const isClickable = isClickableAbsent || isClickableWeekend || isClickableRegularize || isClickablePresent;
                            return (
                              <div className="flex flex-col gap-1 items-center w-full">
                                {(dayObj.badgeLabel || dayObj.status).split(" & ").map((part, idx) => {
                                  let pClass = "";
                                  if (part.includes("Half Day Present")) pClass = "bg-emerald-100 text-emerald-800 border-emerald-300";
                                  else if (part.includes("Pending Reg")) pClass = "bg-amber-100 text-amber-800 border-amber-300";
                                  else if (part.includes("Half Day Absent") || part.includes("Loss of Pay") || part.includes("LOP")) pClass = `bg-rose-100 text-rose-800 border-rose-300 ${isClickable ? "hover:border-rose-450 hover:bg-rose-150" : ""}`;
                                  else if (part.includes("Check-In")) pClass = "bg-teal-100 text-teal-800 border-teal-300";
                                  else if ((dayObj.badgeLabel || "").includes(" & ")) pClass = `bg-primary-500/15 text-primary-500 border-primary-500/30 ${isClickable ? "hover:border-primary-450 hover:bg-primary-500/20" : ""}`;
                                  else {
                                    pClass = dayObj.status === "Present" ? "bg-emerald-100 text-emerald-800 border-emerald-300" :
                                      dayObj.status === "Absent" ? `bg-rose-100 text-rose-800 border-rose-300 ${isClickable ? "hover:border-rose-450 hover:bg-rose-150" : ""}` :
                                        dayObj.status === "Half Day" ? "bg-amber-100 text-amber-800 border-amber-300" :
                                          dayObj.status === "Leave" ? `bg-primary-500/15 text-primary-500 border-primary-500/30 ${isClickable ? "hover:border-primary-450 hover:bg-primary-500/20" : ""}` :
                                            dayObj.status === "Holiday" ? `bg-blue-100 text-blue-800 border-blue-300 ${isClickable ? "hover:border-blue-450 hover:bg-blue-150" : ""}` :
                                              dayObj.status === "Check-In" ? "bg-teal-100 text-teal-800 border-teal-300" :
                                                `bg-neutral-200 text-neutral-700 border-neutral-300 ${isClickable ? "hover:border-neutral-400 hover:bg-neutral-250" : ""}`;
                                  }

                                  return (
                                    <span key={idx} className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border transition-all duration-200 ${isClickable ? "hover:scale-105 active:scale-95 shadow-xs" : ""
                                      } ${pClass}`}>
                                      {idx === 0 && dayObj.badgeEmoji ? <span>{dayObj.badgeEmoji}</span> : null}
                                      <span>{part}</span>
                                    </span>
                                  );
                                })}
                              </div>
                            );
                          })()}
                          {dayObj.used_weekly_grace && (
                            <span title="Weekly 15m grace period applied" className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border whitespace-nowrap bg-indigo-50 text-indigo-700 border-indigo-200 cursor-help mt-1">
                              ℹ️ 15m Grace
                            </span>
                          )}
                          {dayObj.wagesStatus && (dayObj.isWeeklyOff || dayObj.isCompanyHoliday || dayObj.status === "Weekly Off" || dayObj.status === "Holiday") && (
                            <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-extrabold border ${dayObj.wagesStatus === "Approved"
                              ? "bg-amber-50 text-amber-700 border-amber-200"
                              : "bg-neutral-50 text-neutral-600 border-neutral-200"
                              }`}>
                              Wages: {dayObj.wagesStatus}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Shift */}
                      <td className="p-3 text-neutral-750 font-extrabold border-r border-neutral-300 truncate max-w-[170px]">{dayObj.shift}</td>

                      {/* Overtime */}
                      <td className="p-3 text-center pr-6 font-bold text-emerald-700">{dayObj.overtime}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Attendance Resolution Action Selector Modal (Step 1) */}
      {actionChoiceCell && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-neutral-900/60 backdrop-blur-xs p-4 animate-fadeIn">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full border border-neutral-200/90 shadow-2xl animate-scaleIn text-left">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-neutral-100">
              <div>
                <h3 className="text-[16px] font-extrabold text-neutral-900">Resolve Attendance</h3>
                <p className="text-xs text-neutral-500 mt-0.5">
                  Select action for <strong className="text-neutral-850 font-bold">{formatDateStr(actionChoiceCell.dateStr)}</strong> ({actionChoiceCell.status}):
                </p>
              </div>
              <button
                onClick={() => setActionChoiceCell(null)}
                className="w-8 h-8 rounded-xl bg-neutral-100 hover:bg-neutral-200 text-neutral-500 hover:text-neutral-700 flex items-center justify-center transition-colors"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3 my-4">
              {/* Option 1: Apply for Leave */}
              <button
                onClick={() => handleSelectLeave(actionChoiceCell)}
                className="w-full text-left p-3.5 rounded-xl border border-emerald-200/80 bg-emerald-50/40 hover:bg-emerald-50 text-neutral-800 transition-all flex items-center justify-between group shadow-xs hover:shadow-md hover:border-emerald-300 cursor-pointer"
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <DocumentTextIcon className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="text-xs font-extrabold text-neutral-900 group-hover:text-emerald-700 transition-colors">Apply for Leave</div>
                    <div className="text-[11px] text-neutral-500">Deduct CL/SL, PL or Loss of Pay</div>
                  </div>
                </div>
                <ArrowRightIcon className="w-4 h-4 text-neutral-400 group-hover:text-emerald-600 group-hover:translate-x-0.5 transition-all shrink-0" />
              </button>

              {/* Option 2: Apply for Regularization */}
              <button
                onClick={() => handleSelectRegularization(actionChoiceCell)}
                className="w-full text-left p-3.5 rounded-xl border border-cyan-200/80 bg-cyan-50/40 hover:bg-cyan-50 text-neutral-800 transition-all flex items-center justify-between group shadow-xs hover:shadow-md hover:border-cyan-300 cursor-pointer"
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-cyan-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <ClockIcon className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="text-xs font-extrabold text-neutral-900 group-hover:text-cyan-700 transition-colors">Apply for Regularization</div>
                    <div className="text-[11px] text-neutral-500">Adjust check-in / check-out times</div>
                  </div>
                </div>
                <ArrowRightIcon className="w-4 h-4 text-neutral-400 group-hover:text-cyan-600 group-hover:translate-x-0.5 transition-all shrink-0" />
              </button>

              {/* Option 3: Apply for Permission */}
              <button
                onClick={() => handleSelectPermission(actionChoiceCell)}
                className="w-full text-left p-3.5 rounded-xl border border-purple-200/80 bg-purple-50/40 hover:bg-purple-50 text-neutral-800 transition-all flex items-center justify-between group shadow-xs hover:shadow-md hover:border-purple-300 cursor-pointer"
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-purple-500/10 border border-purple-500/20 text-purple-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <ShieldCheckIcon className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="text-xs font-extrabold text-neutral-900 group-hover:text-purple-700 transition-colors">Apply for Permission</div>
                    <div className="text-[11px] text-neutral-500">Request permission hours for this day</div>
                  </div>
                </div>
                <ArrowRightIcon className="w-4 h-4 text-neutral-400 group-hover:text-purple-600 group-hover:translate-x-0.5 transition-all shrink-0" />
              </button>
            </div>

            <div className="pt-2">
              <button
                onClick={() => setActionChoiceCell(null)}
                className="w-full py-2.5 border border-neutral-200 rounded-xl text-xs text-neutral-600 font-bold hover:bg-neutral-100/70 transition-colors text-center cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* LOP/Leave Resolver Modal */}
      {resolvingCell && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-neutral-900/60 backdrop-blur-xs p-4 animate-fadeIn">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full border border-neutral-200/90 shadow-2xl animate-scaleIn">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-neutral-100">
              <div>
                <h3 className="text-[16px] font-extrabold text-neutral-900">Resolve Exception Day</h3>
                <p className="text-xs text-neutral-500 mt-0.5">
                  Log time for <strong className="text-neutral-850 font-bold">{resolvingCell.dayNum} {MONTH_NAMES[selectedMonth - 1]}</strong>
                </p>
              </div>
              <span className="w-8 h-8 rounded-xl bg-cyan-50 border border-cyan-100 text-cyan-600 flex items-center justify-center font-extrabold text-sm shrink-0">
                {resolvingCell.dayNum}
              </span>
            </div>

            <div className="mb-4 text-left flex flex-col gap-3">
              <div>
                <label className="block text-xs font-bold text-neutral-700 mb-1">
                  Duration <span className="text-rose-500">*</span>
                </label>
                <select
                  value={resolveDuration}
                  onChange={(e) => setResolveDuration(e.target.value)}
                  className="w-full px-3.5 py-2.5 border border-neutral-300 rounded-xl text-xs focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 focus:outline-none bg-neutral-50/50 font-bold cursor-pointer"
                >
                  <option value="Full Day">Full Day</option>
                  <option value="First Half">First Half</option>
                  <option value="Second Half">Second Half</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-neutral-700 mb-1">
                  Reason for Exception <span className="text-rose-500">*</span>
                </label>
                <textarea
                  value={resolveReason}
                  onChange={(e) => setResolveReason(e.target.value)}
                  placeholder="Enter reason for resolving..."
                  className="w-full px-3.5 py-2.5 border border-neutral-300 rounded-xl text-xs focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 focus:outline-none placeholder-neutral-400 bg-neutral-50/50 font-semibold"
                  rows={2}
                />
              </div>
            </div>

            <div className="space-y-2.5">
              {/* LOP is always shown; paid leave buttons only shown if available > 0 */}
              {(() => {
                const activePolicyNames = leavePolicies.map((p: any) => p.leave_type.toLowerCase().trim());
                const availableBalances = resolverBalances.filter((b: any) => {
                  const lt = (b.leave_type || "").toLowerCase().trim();
                  return activePolicyNames.includes(lt) && (b.available ?? 0) > 0;
                });
                const hasPaidLeave = !isBalancesLoading && availableBalances.length > 0;
                return (
                  <>
                    {/* Only show LOP when loading OR when no paid leave is available */}
                    {(!hasPaidLeave) && (
                      <button
                        onClick={() => submitResolveAbsent("LOP")}
                        disabled={isResolving}
                        className="w-full text-left px-4 py-3 rounded-xl border border-rose-250 bg-rose-50/60 hover:bg-rose-100/70 text-rose-700 text-xs font-bold transition-all flex justify-between items-center shadow-xs"
                      >
                        <span>Loss of Pay (LOP)</span>
                        <span className="text-[10px] text-rose-600 font-extrabold uppercase tracking-wide bg-white px-2 py-0.5 rounded border border-rose-200">Deducted Pay</span>
                      </button>
                    )}

                    {isBalancesLoading ? (
                      <div className="text-center py-4 text-xs text-neutral-450 animate-pulse font-semibold">
                        Loading available leave categories...
                      </div>
                    ) : hasPaidLeave ? (
                      availableBalances.map((balObj: any) => {
                        const leaveType = balObj.leave_type;
                        const availableVal = balObj.available ?? 0;
                        return (
                          <button
                            key={balObj.id || leaveType}
                            onClick={() => submitResolveAbsent(leaveType)}
                            disabled={isResolving}
                            className="w-full text-left px-4 py-3 rounded-xl border border-emerald-200/90 bg-emerald-50/40 hover:bg-emerald-50 text-neutral-800 text-xs font-bold transition-all flex justify-between items-center shadow-xs hover:border-emerald-300"
                          >
                            <span>{leaveType}</span>
                            <span className="text-[10px] text-emerald-700 font-extrabold bg-white px-2 py-0.5 rounded border border-emerald-200">{availableVal} Left</span>
                          </button>
                        );
                      })
                    ) : null}
                  </>
                );
              })()}
            </div>

            <div className="mt-5 pt-3 border-t border-neutral-100 flex items-center justify-between gap-2">
              <button
                onClick={() => {
                  setResolvingCell(null);
                  setActionChoiceCell(resolvingCell);
                }}
                disabled={isResolving}
                className="px-3.5 py-2.5 rounded-xl bg-neutral-100 hover:bg-neutral-200 text-neutral-700 font-bold text-xs flex items-center gap-1.5 transition-all"
              >
                <span>Back</span>
              </button>
              <button
                onClick={() => setResolvingCell(null)}
                disabled={isResolving}
                className="px-4 py-2.5 border border-neutral-200 rounded-xl text-xs text-neutral-600 font-bold hover:bg-neutral-100/70 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Weekend / Holiday Wages Resolver Modal */}
      {/* Modal for viewing all Approved Overtime ODW Days */}
      {showODWDatesModal && approvedOvertimeWages && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-neutral-900/60 backdrop-blur-xs p-4 animate-fadeIn">
          <div className="bg-white rounded-2xl p-5 max-w-sm w-full border border-neutral-200 shadow-2xl animate-scaleIn text-left">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-neutral-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-700 flex items-center justify-center border border-amber-200">
                  <SparklesIcon className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-neutral-850">Approved Overtime Days</h3>
                  <p className="text-[11px] text-neutral-500 font-medium">+{approvedOvertimeWages.days} Day(s) ODW wage benefit credited</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowODWDatesModal(false)}
                className="w-7 h-7 rounded-lg text-neutral-400 hover:text-neutral-600 hover:bg-neutral-100 flex items-center justify-center transition-colors cursor-pointer"
              >
                <XMarkIcon className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1">
              {approvedOvertimeWages.dates.map((dStr, idx) => {
                const dayMatch = daysDataList.find(d => d.dateStr === dStr);
                let label = dStr;
                try {
                  const [y, m, d] = dStr.split('-');
                  const monthName = ["January","February","March","April","May","June","July","August","September","October","November","December"][parseInt(m, 10) - 1];
                  const dayOfWeek = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10)).getDay()];
                  label = `${dayOfWeek}, ${parseInt(d, 10)} ${monthName} ${y}`;
                } catch {}

                return (
                  <div
                    key={idx}
                    className="flex items-center justify-between p-2.5 rounded-xl border border-neutral-200 bg-neutral-50/70 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <div className="w-2 h-2 rounded-full bg-emerald-500" />
                      <span className="font-bold text-neutral-800">{label}</span>
                    </div>
                    {dayMatch && dayMatch.workingHoursFormatted ? (
                      <span className="font-extrabold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 text-[11px]">
                        {dayMatch.workingHoursFormatted} • Present
                      </span>
                    ) : (
                      <span className="font-extrabold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 text-[11px]">
                        12+ hrs • Present
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-4 pt-3 border-t border-neutral-100 flex items-center justify-between text-xs">
              <span className="text-neutral-500 font-medium">Total: <strong>{approvedOvertimeWages.dates.length} Days</strong></span>
              <button
                type="button"
                onClick={() => setShowODWDatesModal(false)}
                className="px-3 py-1.5 rounded-lg bg-neutral-900 text-white font-bold text-xs hover:bg-neutral-800 transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Overtime ODW Compensation Modal */}
      {overtimeCompData && (
        <OvertimeODWCompensationModal
          isOpen={overtimeCompData.isOpen}
          qualifyingDays={overtimeCompData.qualifyingDays}
          qualifyingCount={overtimeCompData.qualifyingCount}
          compensationDays={overtimeCompData.compensationDays}
          cycleStart={overtimeCompData.cycleStart}
          cycleEnd={overtimeCompData.cycleEnd}
          alreadyRequested={overtimeCompData.alreadyRequested}
          existingStatus={overtimeCompData.existingStatus}
          isLoading={isSubmittingComp}
          onSubmit={handleOvertimeCompSubmit}
          onClose={() => setOvertimeCompData(null)}
        />
      )}

      {resolvingWeekendCell && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-neutral-900/60 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full border border-neutral-200 shadow-2xl animate-scaleIn">
            <h3 className="text-[16px] font-extrabold text-neutral-900 mb-2">Resolve Weekend / Holiday</h3>
            <p className="text-xs text-neutral-500 mb-4">
              Choose how to log <strong className="text-neutral-850 font-bold">{resolvingWeekendCell.dayNum} {MONTH_NAMES[selectedMonth - 1]}</strong>:
            </p>

            {/* Time Selection Fields (Read-Only when punches exist) */}
            {(() => {
              const hasPunches = !!(
                (resolvingWeekendCell.checkIn && resolvingWeekendCell.checkIn !== "-" && resolvingWeekendCell.checkIn !== "—") ||
                (resolvingWeekendCell.cardCheckIn && resolvingWeekendCell.cardCheckIn !== "-" && resolvingWeekendCell.cardCheckIn !== "—")
              );
              return (
                <div className="mb-4 text-left">
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-500">From Time</label>
                        {hasPunches && (
                          <span className="text-[9px] font-semibold text-teal-700 bg-teal-50 px-1.5 py-0.2 rounded border border-teal-200">
                            Recorded
                          </span>
                        )}
                      </div>
                      <TimePicker
                        value={fromTime}
                        onChange={(val) => setFromTime(val)}
                        disabled={hasPunches}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-500">To Time</label>
                        {hasPunches && (
                          <span className="text-[9px] font-semibold text-teal-700 bg-teal-50 px-1.5 py-0.2 rounded border border-teal-200">
                            Recorded
                          </span>
                        )}
                      </div>
                      <TimePicker
                        value={toTime}
                        defaultPeriod="PM"
                        onChange={(val) => setToTime(val)}
                        disabled={hasPunches}
                        className="w-full"
                      />
                    </div>
                  </div>
                  {hasPunches && (
                    <p className="text-[10px] text-neutral-400 mt-1.5">
                      Times are locked to your recorded check-in &amp; check-out.
                    </p>
                  )}
                </div>
              );
            })()}

            {/* Reason Text Area */}
            <div className="mb-4 text-left">
              <label className="block text-xs font-bold text-neutral-700 mb-1">Reason for Claiming One Day Wages</label>
              <textarea
                value={wagesReason}
                onChange={(e) => setWagesReason(e.target.value)}
                placeholder="Enter justification for working on weekend/holiday..."
                className="w-full px-3 py-2 border border-neutral-300 rounded-xl text-xs focus:ring-1 focus:ring-primary-500 focus:outline-none placeholder-neutral-400 bg-neutral-50/50 font-semibold"
                rows={3}
              />
            </div>

            <div className="space-y-3">
              <button
                onClick={submitResolveWeekend}
                disabled={isSubmittingWages}
                className="w-full text-center px-4 py-3 rounded-xl border border-primary-200 bg-primary-50 hover:bg-primary-100 text-primary-700 text-xs font-bold transition-all flex justify-center items-center cursor-pointer"
              >
                {isSubmittingWages ? "Submitting..." : "Claim One Day Wages"}
              </button>

              <button
                onClick={() => setResolvingWeekendCell(null)}
                disabled={isSubmittingWages}
                className="w-full text-center px-4 py-3 rounded-xl border border-neutral-200 bg-white hover:bg-neutral-50 text-neutral-600 text-xs font-bold transition-all flex justify-center items-center cursor-pointer"
              >
                Keep as Weekoff / Holiday
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Attendance Regularization / Time Adjustment Modal */}
      {regularizingCell && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-neutral-900/60 backdrop-blur-xs p-4 animate-fadeIn">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full border border-neutral-200 shadow-2xl animate-scaleIn">
            <h3 className="text-[16px] font-extrabold text-neutral-900 mb-2">Request Time Adjustment</h3>
            <p className="text-xs text-neutral-500 mb-4">
              Submit check-in/check-out corrections for <strong className="text-neutral-850 font-bold">{formatDateStr(regularizingCell.dateStr)}</strong>:
            </p>

            {/* Time Pickers */}
            <div className="grid grid-cols-2 gap-4 mb-4 text-left">
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-500 mb-1">Check-In</label>
                <TimePicker
                  value={regCheckIn}
                  onChange={(val) => setRegCheckIn(val)}
                  disabled={!!(regularizingCell.checkIn && regularizingCell.checkIn !== "-" && regularizingCell.checkIn !== "—")}
                  className="w-full"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-500 mb-1">Check-Out</label>
                <TimePicker
                  value={regCheckOut}
                  defaultPeriod="PM"
                  onChange={(val) => setRegCheckOut(val)}
                  disabled={!!(regularizingCell.checkOut && regularizingCell.checkOut !== "-" && regularizingCell.checkOut !== "—")}
                  className="w-full"
                />
              </div>
            </div>

            {/* Reason Text Area */}
            <div className="mb-4 text-left">
              <label className="block text-xs font-bold text-neutral-700 mb-1">Reason for Adjustment</label>
              <textarea
                value={regReason}
                onChange={(e) => setRegReason(e.target.value)}
                placeholder="Enter justification for time change request..."
                className="w-full px-3 py-2 border border-neutral-300 rounded-xl text-xs focus:ring-1 focus:ring-primary-500 focus:outline-none placeholder-neutral-400 bg-neutral-50/50 font-semibold"
                rows={3}
              />
            </div>

            {(() => {
              const hasCheckIn = !!(regularizingCell.checkIn && regularizingCell.checkIn !== "-" && regularizingCell.checkIn !== "—");
              const hasCheckOut = !!(regularizingCell.checkOut && regularizingCell.checkOut !== "-" && regularizingCell.checkOut !== "—");
              const isAlreadyUpdated = hasCheckIn && hasCheckOut;

              return (
                <div className="space-y-3">
                  {isAlreadyUpdated && (
                    <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-semibold flex items-center gap-2">
                      <span>⚠️</span>
                      <span>This date already has check-in and check-out times recorded. Adjustment cannot be submitted.</span>
                    </div>
                  )}

                  <button
                    onClick={submitRegularizationRequest}
                    disabled={isSubmittingReg || isAlreadyUpdated}
                    className={`w-full text-center px-4 py-3 rounded-xl border text-xs font-bold transition-all flex justify-center items-center ${
                      isAlreadyUpdated
                        ? "border-neutral-200 bg-neutral-100 text-neutral-400 cursor-not-allowed opacity-60"
                        : "border-primary-200 bg-primary-50 hover:bg-primary-100 text-primary-700 cursor-pointer"
                    }`}
                  >
                    {isSubmittingReg ? "Submitting..." : isAlreadyUpdated ? "Check-in & Check-out Already Recorded" : "Submit Adjustment Request"}
                  </button>

                  <button
                    onClick={() => setRegularizingCell(null)}
                    disabled={isSubmittingReg}
                    className="w-full text-center px-4 py-3 rounded-xl border border-neutral-200 bg-white hover:bg-neutral-50 text-neutral-600 text-xs font-bold transition-all flex justify-center items-center cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* Permission Request Modal */}
      {resolvingPermissionCell && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-neutral-900/60 backdrop-blur-xs p-4 animate-fadeIn">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full border border-neutral-200 shadow-2xl animate-scaleIn text-left">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-neutral-100">
              <div>
                <h3 className="text-[16px] font-extrabold text-neutral-900">Apply for Permission</h3>
                <p className="text-xs text-neutral-500 mt-0.5">
                  Submit permission for <strong className="text-neutral-850 font-bold">{formatDateStr(resolvingPermissionCell.dateStr)}</strong>:
                </p>
              </div>
              <span className="w-8 h-8 rounded-xl bg-purple-50 border border-purple-100 text-purple-600 flex items-center justify-center font-extrabold text-sm shrink-0">
                {resolvingPermissionCell.dayNum}
              </span>
            </div>

            {/* Time Pickers */}
            <div className="grid grid-cols-2 gap-4 mb-4 text-left">
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-500 mb-1">From Time</label>
                <TimePicker
                  value={permFromTime}
                  onChange={(val) => setPermFromTime(val)}
                  className="w-full"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-500 mb-1">To Time</label>
                <TimePicker
                  value={permToTime}
                  onChange={(val) => setPermToTime(val)}
                  className="w-full"
                />
              </div>
            </div>

            {/* Reason Text Area */}
            <div className="mb-4 text-left">
              <label className="block text-xs font-bold text-neutral-700 mb-1">
                Reason for Permission <span className="text-rose-500">*</span>
              </label>
              <textarea
                value={permReason}
                onChange={(e) => setPermReason(e.target.value)}
                placeholder="Enter reason for permission request..."
                className="w-full px-3 py-2 border border-neutral-300 rounded-xl text-xs focus:ring-1 focus:ring-primary-500 focus:outline-none placeholder-neutral-400 bg-neutral-50/50 font-semibold"
                rows={3}
              />
            </div>

            <div className="space-y-3">
              <button
                onClick={submitPermissionRequest}
                disabled={isSubmittingPerm}
                className="w-full text-center px-4 py-3 rounded-xl border border-purple-200 bg-purple-50 hover:bg-purple-100 text-purple-700 text-xs font-bold transition-all shadow-xs flex justify-center items-center cursor-pointer hover:border-purple-300"
              >
                {isSubmittingPerm ? "Submitting..." : "Submit Permission Request"}
              </button>

              <button
                onClick={() => setResolvingPermissionCell(null)}
                disabled={isSubmittingPerm}
                className="w-full text-center px-4 py-2.5 border border-neutral-200 bg-white hover:bg-neutral-50 text-neutral-600 text-xs font-bold transition-all flex justify-center items-center rounded-xl cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AttendanceTab;

