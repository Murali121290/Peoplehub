import { API_URL } from '../config/api';
import { getEmployees } from './employeesCache';
import { fetchWithTimeout } from './fetchWithTimeout';
import {
  EvaluationCycle,
  EvaluationResponse,
  KPICategory,
  KPIItem,
  KPIResponseItem,
  EvaluationStage,
  RatingLevel,
  YearlyMonthRecord,
  YearlyMonthKPIEntry,
  YearlyWeekRecord,
  YearlyQuarterRecord,
  YearlyDailyRecord
} from '../types/evaluation.types';
import { calculateOverallScore, calculateKPIScore, calculateCategoryEarned, setRatingScale, getRatingScale } from './scoreService';

export const FISCAL_QUARTERS = [
  { quarterIndex: 1 as const, quarterKey: 'q1' as const, shortName: 'Q1' as const, quarterLabel: 'Q1 (Apr – Jun)', quarterName: 'Quarter 1', monthsIncluded: 'April – June', startMonthName: 'April', endMonthName: 'June', startMonth: 4, endMonth: 6 },
  { quarterIndex: 2 as const, quarterKey: 'q2' as const, shortName: 'Q2' as const, quarterLabel: 'Q2 (Jul – Sep)', quarterName: 'Quarter 2', monthsIncluded: 'July – September', startMonthName: 'July', endMonthName: 'September', startMonth: 7, endMonth: 9 },
  { quarterIndex: 3 as const, quarterKey: 'q3' as const, shortName: 'Q3' as const, quarterLabel: 'Q3 (Oct – Dec)', quarterName: 'Quarter 3', monthsIncluded: 'October – December', startMonthName: 'October', endMonthName: 'December', startMonth: 10, endMonth: 12 },
  { quarterIndex: 4 as const, quarterKey: 'q4' as const, shortName: 'Q4' as const, quarterLabel: 'Q4 (Jan – Mar)', quarterName: 'Quarter 4', monthsIncluded: 'January – March', startMonthName: 'January', endMonthName: 'March', startMonth: 1, endMonth: 3 },
];

export const initializeYearlyQuarterlyRecords = (
  baseStartYear: number,
  startDate?: string,
  endDate?: string
): YearlyQuarterRecord[] => {
  const filterStart = startDate ? startDate.slice(0, 10) : '';
  const filterEnd = endDate ? endDate.slice(0, 10) : '';

  return FISCAL_QUARTERS.map(q => {
    const startYear = q.quarterIndex === 4 ? baseStartYear + 1 : baseStartYear;
    const endYear = q.quarterIndex === 4 ? baseStartYear + 1 : baseStartYear;
    const lastDay = (q.endMonth === 6 || q.endMonth === 9) ? '30' : '31';
    return {
      quarterIndex: q.quarterIndex,
      quarterKey: q.quarterKey,
      quarterLabel: q.quarterLabel,
      quarterName: q.quarterName,
      monthsIncluded: q.monthsIncluded,
      startMonthName: q.startMonthName,
      endMonthName: q.endMonthName,
      startDate: `${startYear}-${String(q.startMonth).padStart(2, '0')}-01`,
      endDate: `${endYear}-${String(q.endMonth).padStart(2, '0')}-${lastDay}`,
      status: 'pending_employee' as const,
      kpiEntries: {}
    };
  }).filter(q => {
    if (filterStart && q.endDate < filterStart) return false;
    if (filterEnd && q.startDate > filterEnd) return false;
    return true;
  });
};

export const initializeYearlyDailyRecords = (startDateStr: string, endDateStr: string): YearlyDailyRecord[] => {
  const records: YearlyDailyRecord[] = [];
  if (!startDateStr || !endDateStr) return records;
  const start = new Date(startDateStr + 'T00:00:00');
  const end = new Date(endDateStr + 'T00:00:00');
  let current = new Date(start);
  let index = 1;
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  while (current <= end) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const dateIso = `${current.getFullYear()}-${pad(current.getMonth() + 1)}-${pad(current.getDate())}`;
    const dayName = dayNames[current.getDay()];
    const shortDay = dayShort[current.getDay()];
    const dayLabel = `${pad(current.getDate())}/${pad(current.getMonth() + 1)} (${shortDay})`;

    records.push({
      dayIndex: index,
      date: dateIso,
      dayLabel,
      dayName,
      status: 'pending_employee',
      kpiEntries: {}
    });

    current.setDate(current.getDate() + 1);
    index++;
  }
  return records;
};

export const FISCAL_MONTHS = [
  { monthIndex: 1, monthKey: 'april', monthName: 'April', shortName: 'Apr', calendarMonth: 4, quarter: 1 as const },
  { monthIndex: 2, monthKey: 'may', monthName: 'May', shortName: 'May', calendarMonth: 5, quarter: 1 as const },
  { monthIndex: 3, monthKey: 'june', monthName: 'June', shortName: 'Jun', calendarMonth: 6, quarter: 1 as const },
  { monthIndex: 4, monthKey: 'july', monthName: 'July', shortName: 'Jul', calendarMonth: 7, quarter: 2 as const },
  { monthIndex: 5, monthKey: 'august', monthName: 'August', shortName: 'Aug', calendarMonth: 8, quarter: 2 as const },
  { monthIndex: 6, monthKey: 'september', monthName: 'September', shortName: 'Sep', calendarMonth: 9, quarter: 2 as const },
  { monthIndex: 7, monthKey: 'october', monthName: 'October', shortName: 'Oct', calendarMonth: 10, quarter: 3 as const },
  { monthIndex: 8, monthKey: 'november', monthName: 'November', shortName: 'Nov', calendarMonth: 11, quarter: 3 as const },
  { monthIndex: 9, monthKey: 'december', monthName: 'December', shortName: 'Dec', calendarMonth: 12, quarter: 3 as const },
  { monthIndex: 10, monthKey: 'january', monthName: 'January', shortName: 'Jan', calendarMonth: 1, quarter: 4 as const },
  { monthIndex: 11, monthKey: 'february', monthName: 'February', shortName: 'Feb', calendarMonth: 2, quarter: 4 as const },
  { monthIndex: 12, monthKey: 'march', monthName: 'March', shortName: 'Mar', calendarMonth: 3, quarter: 4 as const },
];

export const initializeYearlyMonthlyRecords = (
  baseStartYear: number,
  startDate?: string,
  endDate?: string
): YearlyMonthRecord[] => {
  const filterStart = startDate ? startDate.slice(0, 10) : '';
  const filterEnd = endDate ? endDate.slice(0, 10) : '';

  return FISCAL_MONTHS.map(m => {
    const calendarYear = m.calendarMonth >= 4 ? baseStartYear : baseStartYear + 1;
    const lastDay = new Date(calendarYear, m.calendarMonth, 0).getDate();
    return {
      monthIndex: m.monthIndex,
      monthKey: m.monthKey,
      monthName: m.monthName,
      calendarMonth: m.calendarMonth,
      calendarYear,
      quarter: m.quarter,
      startDate: `${calendarYear}-${String(m.calendarMonth).padStart(2, '0')}-01`,
      endDate: `${calendarYear}-${String(m.calendarMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
      status: 'pending_employee' as const,
      kpiEntries: {}
    };
  }).filter(m => {
    if (filterStart && m.endDate < filterStart) return false;
    if (filterEnd && m.startDate > filterEnd) return false;
    return true;
  });
};

export const initializeYearlyWeeklyRecords = (
  baseStartYear: number,
  startDate?: string,
  endDate?: string
): YearlyWeekRecord[] => {
  const records: YearlyWeekRecord[] = [];
  
  // April 1st of the fiscal start year
  const startFiscalDate = new Date(baseStartYear, 3, 1);
  const dayOfApril1 = startFiscalDate.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  // Monday of the week containing April 1st
  const diffToMonday = dayOfApril1 === 0 ? -6 : (dayOfApril1 === 1 ? 0 : 1 - dayOfApril1);
  const firstMonday = new Date(baseStartYear, 3, 1 + diffToMonday);

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  const filterStart = startDate ? startDate.slice(0, 10) : '';
  const filterEnd = endDate ? endDate.slice(0, 10) : '';

  for (let w = 1; w <= 52; w++) {
    // Each week w starts strictly on Monday and ends on Sunday
    const wMonday = new Date(firstMonday.getFullYear(), firstMonday.getMonth(), firstMonday.getDate() + (w - 1) * 7);
    const wSunday = new Date(wMonday.getFullYear(), wMonday.getMonth(), wMonday.getDate() + 6);

    const pad = (n: number) => String(n).padStart(2, '0');
    const startIso = `${wMonday.getFullYear()}-${pad(wMonday.getMonth() + 1)}-${pad(wMonday.getDate())}`;
    const endIso = `${wSunday.getFullYear()}-${pad(wSunday.getMonth() + 1)}-${pad(wSunday.getDate())}`;

    // If an explicit date range is specified, only include weeks that overlap with that range
    if (filterStart && endIso < filterStart) {
      continue;
    }
    if (filterEnd && startIso > filterEnd) {
      continue;
    }

    const startDay = pad(wMonday.getDate());
    const startMonth = pad(wMonday.getMonth() + 1);
    const endDay = pad(wSunday.getDate());
    const endMonth = pad(wSunday.getMonth() + 1);

    const calMonth = wMonday.getMonth() + 1; // 1..12
    const monthIndex = calMonth >= 4 ? calMonth - 3 : calMonth + 9; // 1=Apr..12=Mar
    const quarter: 1 | 2 | 3 | 4 = w <= 13 ? 1 : w <= 26 ? 2 : w <= 39 ? 3 : 4;

    records.push({
      weekIndex: w,
      weekLabel: `W${w} (${startDay}/${startMonth} - ${endDay}/${endMonth})`,
      startDate: startIso,
      endDate: endIso,
      monthIndex,
      monthName: monthNames[wMonday.getMonth()],
      quarter,
      status: 'pending_employee',
      kpiEntries: {}
    });
  }

  return records;
};

// Authoritative source of truth is PostgreSQL database via backend API.
// In-memory + user-scoped sessionStorage cache provides instant stale-while-revalidate rendering.
let memoryCycles: EvaluationCycle[] = [];
let memoryResponses: EvaluationResponse[] = [];
let memoryTeams: any[] = [];
let memoryOwnerKey = '';

const getEvalUserKey = () =>
  (typeof window !== 'undefined' && localStorage.getItem('user_id')) || 'anon';

const readEvalSessionCache = <T,>(suffix: string): T[] => {
  if (typeof window === 'undefined') return [];
  try {
    const raw = sessionStorage.getItem(`peoplehub_eval_${suffix}_${getEvalUserKey()}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const writeEvalSessionCache = (suffix: string, items: any[]) => {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(`peoplehub_eval_${suffix}_${getEvalUserKey()}`, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors
  }
};

const ensureMemoryOwner = () => {
  const currentKey = getEvalUserKey();
  if (memoryOwnerKey !== currentKey) {
    memoryCycles = [];
    memoryResponses = [];
    memoryTeams = [];
    memoryOwnerKey = currentKey;
  }
};

// Purge any legacy evaluation keys from localStorage so browser storage stays 100% clean
if (typeof window !== 'undefined') {
  try {
    localStorage.removeItem('peoplehub_evaluation_responses_v2');
    localStorage.removeItem('peoplehub_evaluation_cycles_v2');
    localStorage.removeItem('peoplehub_rating_scale_v2');
    localStorage.removeItem('peoplehub_evaluation_responses');
    localStorage.removeItem('peoplehub_evaluation_cycles');
    localStorage.removeItem('peoplehub_rating_scale');
  } catch (e) {
    // ignore
  }
}

export interface ManagerKpiTemplateRecord {
  id?: number;
  manager_id: string;
  manager_ids?: string[];
  manager_name?: string;
  template_key: string;
  template_name: string;
  team_id?: string;
  team_name?: string;
  categories: KPICategory[];
  is_default: boolean;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

export const DEFAULT_KPI_CATEGORIES: KPICategory[] = [
  {
    id: 'cat_productivity',
    name: 'Productivity (Number of Active Projects)',
    description: 'Project volume, complexity handling, and throughput page counts',
    weightage: 30,
    kpis: [
      {
        id: 'kpi_proj_simple',
        name: 'Simple Projects',
        description: 'Standard quick turnaround projects completed',
        targetScore: 3.33,
        weightage: 3.33,
        capAtWeight: true,
        targetFromManager: '3',
        targetValue: 3,
        unit: 'projects',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_proj_moderate',
        name: 'Moderate Projects',
        description: 'Multi-step intermediate complexity deliverables',
        targetScore: 3.33,
        weightage: 3.33,
        capAtWeight: true,
        targetFromManager: '11',
        targetValue: 11,
        unit: 'projects',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_proj_complex',
        name: 'Complex Projects',
        description: 'High difficulty customized client assignments',
        targetScore: 3.34,
        weightage: 3.34,
        capAtWeight: true,
        targetFromManager: '1',
        targetValue: 1,
        unit: 'projects',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_pages_first_pass',
        name: 'Number of Pages (First pass)',
        description: 'Total volume of pages processed in initial review pass',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '1950',
        targetValue: 1950,
        unit: 'pages',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_pages_final',
        name: 'Number of Pages (Final pages)',
        description: 'Total approved production-ready output pages delivered',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '1950',
        targetValue: 1950,
        unit: 'pages',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      }
    ]
  },
  {
    id: 'cat_customer_engagement',
    name: 'Customer Engagement',
    description: 'Client communication, SLA compliance, issue escalations, and satisfaction',
    weightage: 30,
    kpis: [
      {
        id: 'kpi_appreciations',
        name: 'Client Appreciations',
        description: 'Direct praise, positive feedback, or awards from customers',
        targetScore: 5,
        weightage: 5,
        targetFromManager: '1',
        targetValue: 1,
        unit: 'appreciations',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: false
      },
      {
        id: 'kpi_effective_comm',
        name: 'Effective Communication (Mail reply within 24 hrs)',
        description: 'Timely and polite response to all client and stakeholder emails',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '<2 delays',
        targetValue: 2,
        unit: 'delays',
        scoringDirection: 'lower_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_ontime_status',
        name: 'Ontime Status Reporting / Daily Update',
        description: 'Daily standup and task tracking sheet consistency',
        targetScore: 5,
        weightage: 5,
        targetFromManager: '0 misses',
        targetValue: 0,
        unit: 'misses',
        scoringDirection: 'lower_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_escalations',
        name: 'Escalations Avoidance',
        description: 'Zero unresolved operational or delivery escalations',
        targetScore: 5,
        weightage: 5,
        targetFromManager: '0',
        targetValue: 0,
        unit: 'escalations',
        scoringDirection: 'lower_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_proactive_problem_solving',
        name: 'Proactive & Problem Solving',
        description: 'Anticipates bottlenecks and implements proactive solutions',
        targetScore: 5,
        weightage: 5,
        targetFromManager: '1 initiative',
        targetValue: 1,
        unit: 'initiatives',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      }
    ]
  },
  {
    id: 'cat_cross_functional',
    name: 'Cross-functional Coordination',
    description: 'Process governance, inter-departmental alignment, and independence',
    weightage: 20,
    kpis: [
      {
        id: 'kpi_process_compliance',
        name: 'Process Compliance',
        description: 'Strict adherence to ISO, security, and quality checklist protocols',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '100%',
        targetValue: 1,
        unit: 'checklists',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_supervision_needed',
        name: 'Internal Communication / Extent of Supervision Needed',
        description: 'Autonomous execution without requiring constant follow-ups',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '<2 followups',
        targetValue: 2,
        unit: 'followups',
        scoringDirection: 'lower_is_better',
        measurementType: 'number',
        isRequired: true
      }
    ]
  },
  {
    id: 'cat_collaborative',
    name: 'Collaborative Approach',
    description: 'Knowledge sharing, mentoring, innovation, and attendance compliance',
    weightage: 20,
    kpis: [
      {
        id: 'kpi_mentoring_innovation',
        name: 'Mentoring / Continuous Improvement / Innovation',
        description: 'Sharing best practices, training peers, and improving workflows',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '2 sessions',
        targetValue: 2,
        unit: 'sessions',
        scoringDirection: 'higher_is_better',
        measurementType: 'number',
        isRequired: true
      },
      {
        id: 'kpi_leave_notification',
        name: 'Leave / WFH Prior Notification Adherence',
        description: 'Advance notice for leaves/WFH without unplanned absences',
        targetScore: 10,
        weightage: 10,
        targetFromManager: '0 unplanned',
        targetValue: 0,
        unit: 'unplanned',
        scoringDirection: 'lower_is_better',
        measurementType: 'number',
        isRequired: true
      }
    ]
  }
];

export const evaluationService = {
  initializeYearlyDailyRecords,
  // DB Fetchers
  async fetchDBEmployees(): Promise<any[]> {
    try {
      return await getEmployees();
    } catch (e) {
      console.warn('Failed to fetch DB employees, checking fallback cache', e);
      return [];
    }
  },

  getTeams(): any[] {
    ensureMemoryOwner();
    if (memoryTeams.length === 0) {
      memoryTeams = readEvalSessionCache<any>('teams');
    }
    return memoryTeams;
  },

  saveTeamsLocal(teams: any[]): void {
    ensureMemoryOwner();
    memoryTeams = Array.isArray(teams) ? teams : [];
    writeEvalSessionCache('teams', memoryTeams);
  },

  async fetchDBTeams(): Promise<any[]> {
    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API_URL}/api/users/teams`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (!res.ok) throw new Error('Failed to fetch teams');
      const data = await res.json();
      const list = Array.isArray(data) ? data : (Array.isArray(data?.teams) ? data.teams : []);
      this.saveTeamsLocal(list);
      return list;
    } catch (e) {
      // If teams API not available, construct dynamic teams from employee departments/teams
      const employees = await this.fetchDBEmployees();
      const teamMap = new Map<string, any>();
      employees.forEach(emp => {
        const teamName = emp.team || emp.department || 'General Team';
        if (!teamMap.has(teamName)) {
          teamMap.set(teamName, {
            id: `team_${teamName.toLowerCase().replace(/\s+/g, '_')}`,
            name: teamName,
            manager_name: emp.reporting_manager || 'Team Lead'
          });
        }
      });
      const fallback = Array.from(teamMap.values());
      this.saveTeamsLocal(fallback);
      return fallback;
    }
  },

  // Multi-user Backend API + Database Synchronization (In-memory cache; no heavy localStorage)
  async fetchRemoteEvaluationData(): Promise<{ cycles: EvaluationCycle[]; responses: EvaluationResponse[] }> {
    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API_URL}/api/performance/evaluation/data`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (res.ok) {
        const data = await res.json();
        const serverCycles = Array.isArray(data.cycles) ? data.cycles : [];
        const serverResponses = Array.isArray(data.responses) ? data.responses : [];
        const serverRatingScale = Array.isArray(data.ratingScale) ? data.ratingScale : null;

        if (serverRatingScale && serverRatingScale.length > 0) {
          setRatingScale(serverRatingScale);
        }

        // Store live authoritative server data in memory
        this.saveCyclesLocal(serverCycles);
        this.saveResponsesLocal(serverResponses);
        return { cycles: serverCycles, responses: serverResponses };
      }
    } catch (e) {
      console.warn('Evaluation backend API offline or unreachable, using active cache', e);
    }
    return { cycles: this.getCycles(), responses: this.getResponses() };
  },

  /**
   * Lightweight, employee-scoped evaluation fetch for pre-checkout verification.
   * Does not overwrite the full E2R session cache.
   */
  async fetchCheckoutEvaluationData(
    employeeIds: string[] = []
  ): Promise<{ cycles: EvaluationCycle[]; responses: EvaluationResponse[] }> {
    try {
      const token = localStorage.getItem('token');
      const cleanedIds = Array.from(
        new Set(employeeIds.map((id) => String(id || '').trim()).filter(Boolean))
      );
      const qs = cleanedIds.length > 0
        ? `?employee_ids=${encodeURIComponent(cleanedIds.join(','))}`
        : '';
      const res = await fetchWithTimeout(
        `${API_URL}/api/performance/evaluation/checkout-data${qs}`,
        { headers: token ? { Authorization: `Bearer ${token}` } : {} },
        10_000,
      );
      if (res.ok) {
        const data = await res.json();
        return {
          cycles: Array.isArray(data.cycles) ? data.cycles : [],
          responses: Array.isArray(data.responses) ? data.responses : [],
        };
      }
    } catch (e) {
      console.warn('Scoped checkout evaluation API unavailable, falling back to full fetch', e);
    }
    return this.fetchRemoteEvaluationData();
  },

  async fetchRatingScale(): Promise<RatingLevel[]> {
    try {
      const token = localStorage.getItem('token');
      const res = await fetch(`${API_URL}/api/performance/rating-scale`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.ratingScale) && data.ratingScale.length > 0) {
          setRatingScale(data.ratingScale);
          return getRatingScale();
        }
      }
    } catch (e) {
      console.warn('Failed to fetch rating scale from backend, using active scale', e);
    }
    return getRatingScale();
  },

  async saveRatingScale(scale: RatingLevel[]): Promise<void> {
    setRatingScale(scale);
    try {
      const token = localStorage.getItem('token');
      await fetch(`${API_URL}/api/performance/rating-scale`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ ratingScale: scale })
      });
    } catch (err) {
      console.warn('Failed to save rating scale to backend', err);
    }
  },

  getCycles(): EvaluationCycle[] {
    ensureMemoryOwner();
    if (memoryCycles.length === 0) {
      memoryCycles = readEvalSessionCache<EvaluationCycle>('cycles');
    }
    return memoryCycles;
  },

  saveCyclesLocal(cycles: EvaluationCycle[]): void {
    ensureMemoryOwner();
    memoryCycles = Array.isArray(cycles) ? cycles : [];
    writeEvalSessionCache('cycles', memoryCycles);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('evaluationUpdated'));
    }
  },

  async saveCycles(cycles: EvaluationCycle[]): Promise<void> {
    this.saveCyclesLocal(cycles);
    try {
      const token = localStorage.getItem('token');
      await fetch(`${API_URL}/api/performance/evaluation/cycles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(cycles)
      });
    } catch (err) {
      console.warn('Failed to save cycles to backend', err);
    }
  },

  getResponses(): EvaluationResponse[] {
    ensureMemoryOwner();
    if (memoryResponses.length === 0) {
      memoryResponses = readEvalSessionCache<EvaluationResponse>('responses');
    }
    return memoryResponses;
  },

  saveResponsesLocal(responses: EvaluationResponse[]): void {
    ensureMemoryOwner();
    memoryResponses = Array.isArray(responses) ? responses : [];
    writeEvalSessionCache('responses', memoryResponses);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('evaluationUpdated'));
    }
  },

  async saveResponses(responses: EvaluationResponse[]): Promise<void> {
    this.saveResponsesLocal(responses);
    try {
      const token = localStorage.getItem('token');
      await fetch(`${API_URL}/api/performance/evaluation/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(responses)
      });
    } catch (err) {
      console.warn('Failed to save responses to backend', err);
    }
  },

  // Workflow Actions
  async createCycleFromHR(cycleData: {
    name: string;
    description?: string;
    teamId: string;
    teamName: string;
    managerId: string;
    managerName: string;
    serviceManagerId?: string;
    serviceManagerName?: string;
    employeeIds: string[];
    startDate: string;
    endDate: string;
    periodName: string;
    frequency?: 'quarterly' | 'monthly' | 'weekly' | 'daily' | 'yearly' | string;
    categories?: KPICategory[];
    templateKey?: string;
  }): Promise<EvaluationCycle> {
    const cycles = this.getCycles();
    const newCycle: EvaluationCycle = {
      id: `cycle_${Date.now()}`,
      name: cycleData.name,
      description: cycleData.description || 'Employee Performance Evaluation',
      teamId: cycleData.teamId,
      teamName: cycleData.teamName,
      managerId: cycleData.managerId,
      managerName: cycleData.managerName,
      serviceManagerId: cycleData.serviceManagerId || cycleData.managerId,
      serviceManagerName: cycleData.serviceManagerName || cycleData.managerName,
      employeeIds: cycleData.employeeIds,
      startDate: cycleData.startDate,
      endDate: cycleData.endDate,
      periodName: cycleData.periodName,
      frequency: cycleData.frequency || 'quarterly',
      status: 'active',
      isActive: true,
      categories: cycleData.categories || DEFAULT_KPI_CATEGORIES,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (cycleData.templateKey) {
      (newCycle as any).templateKey = cycleData.templateKey;
      (newCycle as any).template_key = cycleData.templateKey;
    }

    cycles.unshift(newCycle);
    await this.saveCycles(cycles);
    return newCycle;
  },

  async approveCycleByServiceManager(cycleId: string, allEmployees: any[]): Promise<EvaluationCycle> {
    const cycles = this.getCycles();
    const index = cycles.findIndex(c => c.id === cycleId);
    if (index === -1) throw new Error('Cycle not found');

    const cycle = cycles[index];
    cycle.status = 'active';
    cycle.updatedAt = new Date().toISOString();
    cycles[index] = cycle;
    await this.saveCycles(cycles);

    // Initialize individual employee self-assessment responses
    const responses = this.getResponses();
    cycle.employeeIds.forEach(empId => {
      const existing = responses.find(r => r.cycleId === cycle.id && r.employeeId === String(empId));
      if (!existing) {
        const emp = allEmployees.find(e => String(e.employee_id) === String(empId));
        const initialKpiResponses: Record<string, KPIResponseItem> = {};

        cycle.categories.forEach(cat => {
          cat.kpis.forEach(kpi => {
            initialKpiResponses[kpi.id] = {
              kpiId: kpi.id,
              actualValue: '',
              achievementPercentage: 0,
              earnedScore: 0,
              employeeRemarks: ''
            };
          });
        });

        const empCode = String(emp?.employee_id || empId);
        const newResp: EvaluationResponse = {
          id: `resp_${Date.now()}_${empCode}`,
          cycleId: cycle.id,
          teamId: cycle.teamId,
          employeeId: empCode,
          employeeName: emp ? `${emp.first_name} ${emp.last_name}` : `Employee #${empCode}`,
          employeeCode: empCode,
          designation: emp?.designation || 'Team Member',
          status: 'employee_in_progress',
          kpiResponses: initialKpiResponses,
          employeeOverallScore: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        responses.push(newResp);
      }
    });

    await this.saveResponses(responses);
    return cycle;
  },

  async submitEmployeeEvaluation(
    responseId: string,
    kpiResponses: Record<string, KPIResponseItem>,
    employeeRemarks?: string,
    explicitCategories?: KPICategory[]
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) {
      const localResponses = this.getResponses();
      index = localResponses.findIndex(r => r.id === responseId);
      if (index !== -1) {
        responses.push(localResponses[index]);
        index = responses.length - 1;
      }
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const targetResp = responses[index];
    const cycles = remoteData.cycles && remoteData.cycles.length > 0 ? remoteData.cycles : this.getCycles();
    const cycle = cycles.find(c => c.id === targetResp.cycleId);

    // Prioritize the exact categories from the active worksheet or assigned response
    const categories: KPICategory[] = (explicitCategories && explicitCategories.length > 0)
      ? explicitCategories
      : ((targetResp as any).categories && Array.isArray((targetResp as any).categories) && (targetResp as any).categories.length > 0)
        ? (targetResp as any).categories
        : ((targetResp as any).metrics_data && Array.isArray((targetResp as any).metrics_data) && (targetResp as any).metrics_data.length > 0)
          ? (targetResp as any).metrics_data
          : (cycle?.categories && cycle.categories.length > 0 ? cycle.categories : []);

    const { overallScore } = calculateOverallScore(categories, kpiResponses);

    // Embed filled values into categories structure
    const updatedCategories = categories.map(cat => ({
      ...cat,
      kpis: cat.kpis.map(kpi => {
        const item = kpiResponses[kpi.id] || (kpi.name ? kpiResponses[kpi.name] : null);
        if (item) {
          return {
            ...kpi,
            actualValue: item.actualValue ?? '',
            actual_value: item.actualValue ?? '',
            achievementPercentage: item.achievementPercentage ?? 0,
            earnedScore: item.earnedScore ?? 0,
            earned_score: item.earnedScore ?? 0,
            employeeRemarks: item.employeeRemarks ?? '',
            employee_remark: item.employeeRemarks ?? '',
            isInsufficient: Boolean(item.isInsufficient),
            is_insufficient: Boolean(item.isInsufficient)
          };
        }
        return kpi;
      })
    }));

    const updated: EvaluationResponse = {
      ...responses[index],
      categories: updatedCategories,
      metrics_data: updatedCategories as any,
      kpiResponses,
      employeeOverallScore: overallScore,
      employeeRemarks: employeeRemarks || '',
      employeeSubmittedAt: new Date().toISOString(),
      status: 'manager_review',
      updatedAt: new Date().toISOString()
    };

    // Save only this single updated response — do NOT send the full responses array.
    // Sending the full array would overwrite the server-side JSON store with the frontend's
    // potentially stale localStorage, wiping monthly/quarterly assignments.
    await this.saveResponses([updated]);

    // Update in-memory cache: patch only the changed entry (or append if missing)
    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    // Also sync to Postgres kpi_evaluations table
    try {
      const token = localStorage.getItem('token') || '';
      const rawRecId = String(updated.id || '').replace('resp_', '').replace('eval_', '').trim();
      await fetch(`${API_URL}/api/performance/kpi-evaluations/submit-employee`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          id: rawRecId && !isNaN(Number(rawRecId)) ? Number(rawRecId) : updated.id,
          employee_id: updated.employeeCode || updated.employeeId,
          form: (updated as any).form || updated.periodName || '',
          periodName: updated.periodName || (updated as any).form || '',
          employee_overall_score: overallScore,
          earned_score: String(overallScore),
          employee_remark: employeeRemarks || '',
          metrics_data: updatedCategories,
          categories: updatedCategories,
          responses: kpiResponses,
          kpiResponses: kpiResponses
        })
      });
    } catch (e) {
      console.warn('Postgres kpi_evaluations sync skipped:', e);
    }

    return updated;
  },

  async submitManagerReview(
    responseId: string,
    managerData: {
      kpiResponses: Record<string, KPIResponseItem>;
      managerScore?: number;
      managerRemarks?: string;
    }
  ): Promise<EvaluationResponse> {
    const responses = this.getResponses();
    const index = responses.findIndex(r => r.id === responseId);
    if (index === -1) throw new Error('Evaluation response not found');

    const current = responses[index];
    const cycles = this.getCycles();
    const cycle = cycles.find(c => c.id === current.cycleId);
    const categories: KPICategory[] = (current as any).categories && Array.isArray((current as any).categories) && (current as any).categories.length > 0
      ? (current as any).categories
      : ((current as any).metrics_data && Array.isArray((current as any).metrics_data) && (current as any).metrics_data.length > 0)
        ? (current as any).metrics_data
        : (cycle?.categories || []);

    const { overallScore } = calculateOverallScore(categories, managerData.kpiResponses);
    const finalScore = managerData.managerScore !== undefined ? managerData.managerScore : overallScore;

    // Embed filled manager values into categories structure
    const updatedCategories = categories.map(cat => ({
      ...cat,
      kpis: cat.kpis.map(kpi => {
        const item = managerData.kpiResponses[kpi.id] || (kpi.name ? managerData.kpiResponses[kpi.name] : null);
        if (item) {
          return {
            ...kpi,
            actualValue: item.actualValue ?? '',
            actual_value: item.actualValue ?? '',
            achievementPercentage: item.achievementPercentage ?? 0,
            earnedScore: item.earnedScore ?? 0,
            earned_score: item.earnedScore ?? 0,
            employeeRemarks: item.employeeRemarks ?? '',
            employee_remark: item.employeeRemarks ?? '',
            managerActualValue: item.managerActualValue ?? '',
            manager_actual_pm: item.managerActualValue ?? '',
            managerScore: item.managerScore ?? null,
            manager_score: item.managerScore ?? null,
            managerRemarks: item.managerRemarks ?? '',
            manager_remark: item.managerRemarks ?? '',
            isInsufficient: Boolean(item.isInsufficient),
            is_insufficient: Boolean(item.isInsufficient),
            isWaived: Boolean(item.isWaived || item.fullCreditGranted),
            fullCreditGranted: Boolean(item.isWaived || item.fullCreditGranted)
          };
        }
        return kpi;
      })
    }));

    const updated: EvaluationResponse = {
      ...current,
      categories: updatedCategories,
      kpiResponses: managerData.kpiResponses,
      managerScore: finalScore,
      serviceManagerScore: finalScore,
      managerRemarks: managerData.managerRemarks || '',
      managerReviewedAt: new Date().toISOString(),
      serviceManagerApprovedAt: new Date().toISOString(),
      status: 'approved',
      updatedAt: new Date().toISOString()
    };

    responses[index] = updated;
    // Send only the single updated response — do NOT send the full array (would overwrite server JSON store)
    await this.saveResponses([updated]);
    const localResponses2 = this.getResponses();
    const localIdx2 = localResponses2.findIndex(r => r.id === updated.id);
    if (localIdx2 >= 0) { localResponses2[localIdx2] = updated; } else { localResponses2.push(updated); }
    this.saveResponsesLocal(localResponses2);

    // Also sync to Postgres kpi_evaluations table
    try {
      const token = localStorage.getItem('token') || '';
      const recId = String(updated.id || '').replace('resp_', '').trim();
      await fetch(`${API_URL}/api/performance/kpi-evaluations/review-manager`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          id: recId && !isNaN(Number(recId)) ? Number(recId) : updated.id,
          employee_id: updated.employeeCode || updated.employeeId,
          form: (updated as any).form || updated.periodName,
          manager_score: finalScore,
          manager_approve_score: String(finalScore),
          manager_remark: managerData.managerRemarks || '',
          metrics_data: updatedCategories,
          categories: updatedCategories,
          responses: managerData.kpiResponses,
          kpiResponses: managerData.kpiResponses
        })
      });
    } catch (e) {
      console.warn('Postgres kpi_evaluations review sync skipped:', e);
    }

    return updated;
  },

  async approveServiceManagerReview(
    responseId: string,
    smData: {
      serviceManagerScore?: number;
      serviceManagerRemarks?: string;
    }
  ): Promise<EvaluationResponse> {
    const responses = this.getResponses();
    const index = responses.findIndex(r => r.id === responseId);
    if (index === -1) throw new Error('Evaluation response not found');

    const current = responses[index];
    const finalScore = smData.serviceManagerScore !== undefined
      ? smData.serviceManagerScore
      : (current.managerScore || current.employeeOverallScore);

    const updated: EvaluationResponse = {
      ...current,
      serviceManagerScore: finalScore,
      serviceManagerRemarks: smData.serviceManagerRemarks || '',
      serviceManagerApprovedAt: new Date().toISOString(),
      status: 'approved',
      updatedAt: new Date().toISOString()
    };

    responses[index] = updated;
    // Send only the single updated response — do NOT send the full array (would overwrite server JSON store)
    await this.saveResponses([updated]);
    const localResponses3 = this.getResponses();
    const localIdx3 = localResponses3.findIndex(r => r.id === updated.id);
    if (localIdx3 >= 0) { localResponses3[localIdx3] = updated; } else { localResponses3.push(updated); }
    this.saveResponsesLocal(localResponses3);

    // Also sync to Postgres kpi_evaluations table
    try {
      const token = localStorage.getItem('token') || '';
      await fetch(`${API_URL}/api/performance/kpi-evaluations/approve-service-manager`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          employee_id: updated.employeeCode || updated.employeeId,
          service_manager_score: String(finalScore),
          remark: smData.serviceManagerRemarks || '',
          decision: 'Approved'
        })
      });
    } catch (e) {
      console.warn('Postgres kpi_evaluations approve sync skipped:', e);
    }

    return updated;
  },

  async returnEvaluation(
    responseId: string,
    reason: string,
    returnTo: 'employee' | 'manager',
    byRole: 'manager' | 'service_manager'
  ): Promise<EvaluationResponse> {
    const responses = this.getResponses();
    const index = responses.findIndex(r => r.id === responseId);
    if (index === -1) throw new Error('Evaluation response not found');

    const updated: EvaluationResponse = {
      ...responses[index],
      status: returnTo === 'employee' ? 'returned_to_employee' : 'returned_to_manager',
      returnReason: reason,
      returnedByRole: byRole,
      updatedAt: new Date().toISOString()
    };

    responses[index] = updated;
    await this.saveResponses(responses);
    return updated;
  },

  async triggerEvaluationRollup(): Promise<{ success: boolean; message: string; rolled_up_count: number }> {
    const token = localStorage.getItem('token') || '';
    const res = await fetch(`${API_URL}/api/performance/kpi-evaluations/rollup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      }
    });
    if (!res.ok) throw new Error('Rollup failed');
    return res.json();
  },

  async convertDailyToWeekly(params: {
    employeeId?: string;
    weekStart?: string;
    weekEnd?: string;
    recordIds?: (string | number)[];
  }): Promise<{ success: boolean; message: string; weekly_evaluation?: any }> {
    const token = localStorage.getItem('token') || '';
    const res = await fetch(`${API_URL}/api/performance/kpi-evaluations/convert-daily-to-weekly`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        employee_id: params.employeeId,
        week_start: params.weekStart,
        week_end: params.weekEnd,
        record_ids: params.recordIds
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || err.error || 'Conversion to weekly failed');
    }
    return res.json();
  },

  async convertEvaluations(params: {
    employeeId?: string;
    fromFrequency: 'daily' | 'weekly' | 'monthly' | 'quarterly';
    toFrequency: 'weekly' | 'monthly' | 'quarterly' | 'yearly';
    recordIds?: (string | number)[];
  }): Promise<{ success: boolean; message: string; evaluation?: any; weekly_evaluation?: any }> {
    const token = localStorage.getItem('token') || '';
    const res = await fetch(`${API_URL}/api/performance/kpi-evaluations/convert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        employee_id: params.employeeId,
        from_frequency: params.fromFrequency,
        to_frequency: params.toFrequency,
        record_ids: params.recordIds
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || err.error || `Conversion from ${params.fromFrequency} to ${params.toFrequency} failed`);
    }
    return res.json();
  },


  async createAndAssignKpiMetrics(data: {
    formName: string;
    teamId: string;
    teamName: string;
    managerId: string;
    managerName: string;
    serviceManagerId?: string;
    serviceManagerName?: string;
    employeeIds: string[];
    periodName: string;
    startDate: string;
    endDate: string;
    categories: KPICategory[];
    allEmployees: any[];
    frequency?: string;
    milestone_frequency?: 'monthly' | 'weekly' | 'quarterly' | 'annual' | 'daily';
    templateKey?: string;
    templateName?: string;
  }): Promise<{ cycle: EvaluationCycle; responses: EvaluationResponse[] }> {
    const targetEmployees = data.employeeIds.map(empId => {
      const found = data.allEmployees.find(e => String(e.employee_id || '') === String(empId));
      return {
        employee_id: String(empId),
        name: found ? (`${found.first_name || ''} ${found.last_name || ''}`.trim() || found.name) : `Employee ${empId}`
      };
    });

    const baseStartYear = data.startDate ? parseInt(data.startDate.slice(0, 4), 10) : new Date().getFullYear();
    const isYearly = (data.frequency || '').toLowerCase() === 'yearly' || (data.frequency || '').toLowerCase() === 'annual';
    const isDaily = (data.frequency || '').toLowerCase() === 'daily';
    const isWeekly = (data.frequency || '').toLowerCase() === 'weekly';
    const subFreq = isYearly ? (data.milestone_frequency || 'monthly') : (isDaily ? 'daily' : undefined);
    const initialMonthlyRecords = isYearly && subFreq === 'monthly' ? initializeYearlyMonthlyRecords(baseStartYear, data.startDate, data.endDate) : undefined;
    const initialWeeklyRecords = isYearly && subFreq === 'weekly' ? initializeYearlyWeeklyRecords(baseStartYear, data.startDate, data.endDate) : (isWeekly ? [] : undefined);
    const initialQuarterlyRecords = isYearly && subFreq === 'quarterly' ? initializeYearlyQuarterlyRecords(baseStartYear, data.startDate, data.endDate) : undefined;
    const initialDailyRecords = (isDaily || (isYearly && subFreq === 'daily')) ? initializeYearlyDailyRecords(data.startDate, data.endDate) : undefined;

    // 1. Assign to PostgreSQL kpi_evaluations table (strictly 1 row per employee)
    const token = localStorage.getItem('token') || '';
    const assignRes = await fetch(`${API_URL}/api/performance/kpi-evaluations/assign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        form: data.formName,
        team_id: data.teamId,
        team_name: data.teamName,
        periodName: data.periodName,
        frequency: data.frequency || 'quarterly',
        milestone_frequency: subFreq,
        startDate: data.startDate,
        endDate: data.endDate,
        reporting_manager: data.managerName,
        reporting_manager_id: data.managerId,
        service_manager: data.serviceManagerName,
        service_manager_id: data.serviceManagerId,
        template_key: data.templateKey || 'form_1',
        template_name: data.templateName || '',
        monthly_records: initialMonthlyRecords,
        weekly_records: isWeekly ? [] : initialWeeklyRecords,
        quarterly_records: initialQuarterlyRecords,
        daily_records: initialDailyRecords,
        employees: targetEmployees,
        categories: data.categories
      })
    });

    if (!assignRes.ok) {
      const errJson = await assignRes.json().catch(() => ({}));
      throw new Error(errJson.error || errJson.message || `Failed to assign KPI metrics (Status ${assignRes.status})`);
    }

    // 2. Fetch fresh, official data directly from DB
    const remoteData = await this.fetchRemoteEvaluationData();
    const cycle = remoteData.cycles.find(c => c.name === data.formName || (c as any).form === data.formName) || remoteData.cycles[0];
    return {
      cycle: cycle || {
        id: `cycle_${Date.now()}`,
        name: data.formName,
        teamId: data.teamId,
        teamName: data.teamName,
        managerId: data.managerId,
        managerName: data.managerName,
        employeeIds: data.employeeIds,
        startDate: data.startDate,
        endDate: data.endDate,
        periodName: data.periodName,
        status: 'active',
        categories: data.categories,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      responses: remoteData.responses
    };
  },

  // Fetch Manager Templates (Form 1..4) from PostgreSQL DB
  async getManagerTemplates(managerId?: string, teamId?: string, teamName?: string): Promise<{
    templates: ManagerKpiTemplateRecord[];
    active_key: string;
  }> {
    try {
      const token = localStorage.getItem('token') || '';
      const params = new URLSearchParams();
      if (managerId) params.append('manager_id', managerId);
      if (teamId) params.append('team_id', teamId);
      if (teamName) params.append('team_name', teamName);

      const queryString = params.toString();
      if (!queryString) return { templates: [], active_key: 'form_1' };

      const res = await fetch(`${API_URL}/api/performance/kpi-templates/manager?${queryString}`, {
        headers: {
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        }
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.templates)) {
        return {
          templates: data.templates,
          active_key: data.active_key || 'form_1'
        };
      }
    } catch (e) {
      console.warn('Failed to fetch manager KPI templates from DB:', e);
    }
    return { templates: [], active_key: 'form_1' };
  },

  // Save/Upsert a specific form template for a manager in PostgreSQL DB
  async saveManagerTemplate(payload: {
    manager_id?: string;
    manager_ids?: string[];
    manager_name?: string;
    template_key: string;
    template_name?: string;
    team_id?: string;
    team_name?: string;
    categories: KPICategory[];
    is_default?: boolean;
    status?: string;
  }): Promise<{ success: boolean; template?: ManagerKpiTemplateRecord; templates?: ManagerKpiTemplateRecord[]; error?: string }> {
    try {
      const token = localStorage.getItem('token') || '';
      const res = await fetch(`${API_URL}/api/performance/kpi-templates/manager`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      return data;
    } catch (e: any) {
      return { success: false, error: e.message || 'Failed to save template' };
    }
  },

  // Rename a template
  async renameManagerTemplate(managerId: string, templateKey: string, newName: string): Promise<{ success: boolean; template?: ManagerKpiTemplateRecord; error?: string }> {
    try {
      const token = localStorage.getItem('token') || '';
      const res = await fetch(`${API_URL}/api/performance/kpi-templates/manager/rename`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          manager_id: managerId,
          template_key: templateKey,
          template_name: newName
        })
      });
      const data = await res.json();
      return data;
    } catch (e: any) {
      return { success: false, error: e.message || 'Failed to rename template' };
    }
  },

  // Delete a form template for a manager
  async deleteManagerTemplate(managerId: string | string[], templateKey: string): Promise<{ success: boolean; error?: string }> {
    try {
      const token = localStorage.getItem('token') || '';
      const res = await fetch(`${API_URL}/api/performance/kpi-templates/manager/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          manager_id: Array.isArray(managerId) ? managerId.join(',') : managerId,
          template_key: templateKey
        })
      });
      const data = await res.json();
      return data;
    } catch (e: any) {
      return { success: false, error: e.message || 'Failed to delete template' };
    }
  },

  // Get system default categories from DB
  async getSystemDefaultKpiTemplate(): Promise<KPICategory[]> {
    try {
      const token = localStorage.getItem('token') || '';
      const res = await fetch(`${API_URL}/api/performance/kpi-templates/system-default`, {
        headers: {
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        }
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.categories)) {
        return data.categories;
      }
    } catch (e) {
      console.warn('Failed to fetch system default template from DB:', e);
    }
    return DEFAULT_KPI_CATEGORIES;
  },

  // Yearly Evaluation: Submit Monthly Milestone Actuals by Employee
  async submitYearlyMonthActuals(
    responseId: string,
    monthIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\b(20\d\d)\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let monthlyRecords: YearlyMonthRecord[] = resp.monthly_records || [];
    if (!monthlyRecords || monthlyRecords.length === 0) {
      monthlyRecords = initializeYearlyMonthlyRecords(baseYear, resp.startDate, resp.endDate);
    }

    // Calculate month employee score based on categories & kpiEntries
    let monthScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      monthScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    monthScore = Number(Math.min(100, monthScore).toFixed(2));

    const updatedMonthlyRecords = monthlyRecords.map(m => {
      if (m.monthIndex === monthIndex) {
        return {
          ...m,
          status: 'submitted_to_manager' as const,
          employeeSubmittedAt: new Date().toISOString(),
          employeeScore: monthScore,
          employeeRemarks: employeeRemarks || '',
          categories: m.categories && m.categories.length > 0 ? m.categories : categories,
          kpiEntries: { ...m.kpiEntries, ...kpiEntries }
        };
      }
      return m;
    });

    const submittedOrApproved = updatedMonthlyRecords.filter(m => m.employeeScore !== undefined && m.status !== 'pending_employee');
    const overallEmployeeScore = submittedOrApproved.length > 0
      ? Number((submittedOrApproved.reduce((sum, m) => sum + (m.employeeScore || 0), 0) / submittedOrApproved.length).toFixed(2))
      : monthScore;

    const updated: EvaluationResponse = {
      ...resp,
      monthly_records: updatedMonthlyRecords,
      employeeOverallScore: overallEmployeeScore,
      status: 'manager_review',
      employeeSubmittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Approve Monthly Milestone Score by Manager
  async approveYearlyMonthScore(
    responseId: string,
    monthIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    managerRemarks?: string,
    explicitCategories?: KPICategory[],
    explicitScore?: number
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = explicitCategories && explicitCategories.length > 0
      ? explicitCategories
      : (resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES);

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\b(20\d\d)\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let monthlyRecords: YearlyMonthRecord[] = resp.monthly_records || [];
    if (!monthlyRecords || monthlyRecords.length === 0) {
      monthlyRecords = initializeYearlyMonthlyRecords(baseYear, resp.startDate, resp.endDate);
    }

    // Calculate month manager score based on explicitScore or categories & kpiEntries
    let monthScore = 0;
    if (explicitScore !== undefined && !isNaN(explicitScore) && explicitScore !== null) {
      monthScore = Number(Math.min(100, explicitScore).toFixed(2));
    } else {
      categories.forEach(cat => {
        let rawCat = 0;
        cat.kpis.forEach(kpi => {
          const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
          if (entry?.isWaived || (entry as any)?.fullCreditGranted) {
            rawCat += (Number(kpi.targetScore ?? kpi.weightage) || 0);
          } else {
            const mgrActual = entry?.managerActualValue ?? entry?.manager_actual_pm ?? entry?.actualValue ?? '';
            const calc = calculateKPIScore(kpi, mgrActual);
            rawCat += calc.earnedScore;
          }
        });
        monthScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
      });
      monthScore = Number(Math.min(100, monthScore).toFixed(2));
    }

    const updatedMonthlyRecords = monthlyRecords.map(m => {
      if (m.monthIndex === monthIndex) {
        return {
          ...m,
          status: 'manager_approved' as const,
          managerApprovedAt: new Date().toISOString(),
          managerScore: monthScore,
          managerRemarks: managerRemarks || '',
          categories: m.categories && m.categories.length > 0 ? m.categories : categories,
          kpiEntries: { ...m.kpiEntries, ...kpiEntries }
        };
      }
      return m;
    });

    const approvedMonths = updatedMonthlyRecords.filter(m => m.status === 'manager_approved' && m.managerScore !== undefined);
    const overallManagerScore = approvedMonths.length > 0
      ? Number((approvedMonths.reduce((sum, m) => sum + (m.managerScore || 0), 0) / approvedMonths.length).toFixed(2))
      : monthScore;

    const isLastFiscalMonthApproved = updatedMonthlyRecords.some(m => m.monthIndex === 12 && m.status === 'manager_approved');
    const isYearlyComplete = approvedMonths.length === 12 || isLastFiscalMonthApproved;

    const updated: EvaluationResponse = {
      ...resp,
      monthly_records: updatedMonthlyRecords,
      managerScore: overallManagerScore,
      managerReviewedAt: new Date().toISOString(),
      managerRemarks: managerRemarks || resp.managerRemarks || '',
      status: isYearlyComplete ? 'approved' : 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Reopen Monthly Milestone by Manager (send back to employee for revision)
  async reopenYearlyMonth(
    responseId: string,
    monthIndex: number,
    reopenRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    let monthlyRecords: YearlyMonthRecord[] = resp.monthly_records || [];
    if (!monthlyRecords || monthlyRecords.length === 0) {
      throw new Error('No monthly records found for this yearly evaluation');
    }

    const updatedMonthlyRecords = monthlyRecords.map(m => {
      if (m.monthIndex === monthIndex) {
        return {
          ...m,
          status: 'pending_employee' as const,
          employeeRemarks: m.employeeRemarks || '',
          managerRemarks: reopenRemarks || m.managerRemarks || '',
          managerScore: undefined,
          managerApprovedAt: undefined
        };
      }
      return m;
    });

    const approvedMonths = updatedMonthlyRecords.filter(m => m.status === 'manager_approved' && m.managerScore !== undefined);
    const overallManagerScore = approvedMonths.length > 0
      ? Number((approvedMonths.reduce((sum, m) => sum + (m.managerScore || 0), 0) / approvedMonths.length).toFixed(2))
      : undefined;

    const updated: EvaluationResponse = {
      ...resp,
      monthly_records: updatedMonthlyRecords,
      managerScore: overallManagerScore,
      status: 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Submit Weekly Milestone Actuals by Employee (Option 1)
  async submitYearlyWeekActuals(
    responseId: string,
    weekIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\b(20\d\d)\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let weeklyRecords: YearlyWeekRecord[] = resp.weekly_records || [];
    if (!weeklyRecords || weeklyRecords.length === 0) {
      weeklyRecords = initializeYearlyWeeklyRecords(baseYear);
    }

    // Calculate week employee score based on categories & kpiEntries
    let weekScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      weekScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    weekScore = Number(Math.min(100, weekScore).toFixed(2));

    const updatedWeeklyRecords = weeklyRecords.map(w => {
      if (w.weekIndex === weekIndex) {
        return {
          ...w,
          status: 'submitted_to_manager' as const,
          employeeSubmittedAt: new Date().toISOString(),
          employeeScore: weekScore,
          employeeRemarks: employeeRemarks || '',
          categories: w.categories && w.categories.length > 0 ? w.categories : categories,
          kpiEntries: { ...w.kpiEntries, ...kpiEntries }
        };
      }
      return w;
    });

    const submittedOrApproved = updatedWeeklyRecords.filter(w => w.employeeScore !== undefined && w.status !== 'pending_employee');
    const overallEmployeeScore = submittedOrApproved.length > 0
      ? Number((submittedOrApproved.reduce((sum, w) => sum + (w.employeeScore || 0), 0) / submittedOrApproved.length).toFixed(2))
      : weekScore;

    const updated: EvaluationResponse = {
      ...resp,
      weekly_records: updatedWeeklyRecords,
      employeeOverallScore: overallEmployeeScore,
      status: 'manager_review',
      employeeSubmittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Approve Weekly Milestone Score by Manager (Option 1)
  async approveYearlyWeekScore(
    responseId: string,
    weekIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    managerRemarks?: string,
    explicitCategories?: KPICategory[],
    explicitScore?: number
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = explicitCategories && explicitCategories.length > 0
      ? explicitCategories
      : (resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES);

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\b(20\d\d)\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let weeklyRecords: YearlyWeekRecord[] = resp.weekly_records || [];
    if (!weeklyRecords || weeklyRecords.length === 0) {
      weeklyRecords = initializeYearlyWeeklyRecords(baseYear);
    }

    // Calculate week manager score based on explicitScore or categories & kpiEntries
    let weekScore = 0;
    if (explicitScore !== undefined && !isNaN(explicitScore) && explicitScore !== null) {
      weekScore = Number(Math.min(100, explicitScore).toFixed(2));
    } else {
      categories.forEach(cat => {
        let rawCat = 0;
        cat.kpis.forEach(kpi => {
          const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
          if (entry?.isWaived || (entry as any)?.fullCreditGranted) {
            rawCat += (Number(kpi.targetScore ?? kpi.weightage) || 0);
          } else {
            const mgrActual = entry?.managerActualValue ?? entry?.manager_actual_pm ?? entry?.actualValue ?? '';
            const calc = calculateKPIScore(kpi, mgrActual);
            rawCat += calc.earnedScore;
          }
        });
        weekScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
      });
      weekScore = Number(Math.min(100, weekScore).toFixed(2));
    }

    const updatedWeeklyRecords = weeklyRecords.map(w => {
      if (w.weekIndex === weekIndex) {
        return {
          ...w,
          status: 'manager_approved' as const,
          managerApprovedAt: new Date().toISOString(),
          managerScore: weekScore,
          managerRemarks: managerRemarks || '',
          categories: w.categories && w.categories.length > 0 ? w.categories : categories,
          kpiEntries: { ...w.kpiEntries, ...kpiEntries }
        };
      }
      return w;
    });

    const approvedWeeks = updatedWeeklyRecords.filter(w => w.status === 'manager_approved' && w.managerScore !== undefined);
    const overallManagerScore = approvedWeeks.length > 0
      ? Number((approvedWeeks.reduce((sum, w) => sum + (w.managerScore || 0), 0) / approvedWeeks.length).toFixed(2))
      : weekScore;

    const isLastWeekApproved = updatedWeeklyRecords.some(w => w.weekIndex === 52 && w.status === 'manager_approved');
    const isYearlyComplete = approvedWeeks.length === 52 || isLastWeekApproved;

    const updated: EvaluationResponse = {
      ...resp,
      weekly_records: updatedWeeklyRecords,
      managerScore: overallManagerScore,
      managerReviewedAt: new Date().toISOString(),
      managerRemarks: managerRemarks || resp.managerRemarks || '',
      status: isYearlyComplete ? 'approved' : 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Reopen Weekly Milestone by Manager (send back to employee for revision)
  async reopenYearlyWeek(
    responseId: string,
    weekIndex: number,
    reopenRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    let weeklyRecords: YearlyWeekRecord[] = resp.weekly_records || [];
    if (!weeklyRecords || weeklyRecords.length === 0) {
      throw new Error('No weekly records found for this yearly evaluation');
    }

    const updatedWeeklyRecords = weeklyRecords.map(w => {
      if (w.weekIndex === weekIndex) {
        return {
          ...w,
          status: 'pending_employee' as const,
          employeeRemarks: w.employeeRemarks || '',
          managerRemarks: reopenRemarks || w.managerRemarks || '',
          managerScore: undefined,
          managerApprovedAt: undefined
        };
      }
      return w;
    });

    const approvedWeeks = updatedWeeklyRecords.filter(w => w.status === 'manager_approved' && w.managerScore !== undefined);
    const overallManagerScore = approvedWeeks.length > 0
      ? Number((approvedWeeks.reduce((sum, w) => sum + (w.managerScore || 0), 0) / approvedWeeks.length).toFixed(2))
      : undefined;

    const updated: EvaluationResponse = {
      ...resp,
      weekly_records: updatedWeeklyRecords,
      managerScore: overallManagerScore,
      status: 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Submit Quarterly Milestone Actuals by Employee
  async submitYearlyQuarterActuals(
    responseId: string,
    quarterIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\b(20\d\d)\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let quarterlyRecords: YearlyQuarterRecord[] = resp.quarterly_records || [];
    if (!quarterlyRecords || quarterlyRecords.length === 0) {
      quarterlyRecords = initializeYearlyQuarterlyRecords(baseYear, resp.startDate, resp.endDate);
    }

    // Calculate quarter employee score based on categories & kpiEntries
    let quarterScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      quarterScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    quarterScore = Number(Math.min(100, quarterScore).toFixed(2));

    const updatedQuarterlyRecords = quarterlyRecords.map(q => {
      if (q.quarterIndex === quarterIndex) {
        return {
          ...q,
          status: 'submitted_to_manager' as const,
          employeeSubmittedAt: new Date().toISOString(),
          employeeScore: quarterScore,
          employeeRemarks: employeeRemarks || '',
          categories: q.categories && q.categories.length > 0 ? q.categories : categories,
          kpiEntries: { ...q.kpiEntries, ...kpiEntries }
        };
      }
      return q;
    });

    const submittedOrApproved = updatedQuarterlyRecords.filter(q => q.employeeScore !== undefined && q.status !== 'pending_employee');
    const overallEmployeeScore = submittedOrApproved.length > 0
      ? Number((submittedOrApproved.reduce((sum, q) => sum + (q.employeeScore || 0), 0) / submittedOrApproved.length).toFixed(2))
      : quarterScore;

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'quarterly',
      quarterly_records: updatedQuarterlyRecords,
      employeeOverallScore: overallEmployeeScore,
      status: 'manager_review',
      employeeSubmittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Approve Quarterly Milestone Score by Manager
  async approveYearlyQuarterScore(
    responseId: string,
    quarterIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    managerRemarks?: string,
    explicitCategories?: KPICategory[],
    explicitScore?: number
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = explicitCategories && explicitCategories.length > 0
      ? explicitCategories
      : (resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES);

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\b(20\d\d)\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let quarterlyRecords: YearlyQuarterRecord[] = resp.quarterly_records || [];
    if (!quarterlyRecords || quarterlyRecords.length === 0) {
      quarterlyRecords = initializeYearlyQuarterlyRecords(baseYear, resp.startDate, resp.endDate);
    }

    // Calculate quarter manager score based on explicitScore or categories & kpiEntries
    let quarterScore = 0;
    if (explicitScore !== undefined && !isNaN(explicitScore) && explicitScore !== null) {
      quarterScore = Number(Math.min(100, explicitScore).toFixed(2));
    } else {
      categories.forEach(cat => {
        let rawCat = 0;
        cat.kpis.forEach(kpi => {
          const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
          if (entry?.isWaived || (entry as any)?.fullCreditGranted) {
            rawCat += (Number(kpi.targetScore ?? kpi.weightage) || 0);
          } else {
            const mgrActual = entry?.managerActualValue ?? entry?.manager_actual_pm ?? entry?.actualValue ?? '';
            const calc = calculateKPIScore(kpi, mgrActual);
            rawCat += calc.earnedScore;
          }
        });
        quarterScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
      });
      quarterScore = Number(Math.min(100, quarterScore).toFixed(2));
    }

    const updatedQuarterlyRecords = quarterlyRecords.map(q => {
      if (q.quarterIndex === quarterIndex) {
        return {
          ...q,
          status: 'manager_approved' as const,
          managerApprovedAt: new Date().toISOString(),
          managerScore: quarterScore,
          managerRemarks: managerRemarks || '',
          categories: q.categories && q.categories.length > 0 ? q.categories : categories,
          kpiEntries: { ...q.kpiEntries, ...kpiEntries }
        };
      }
      return q;
    });

    const approvedQuarters = updatedQuarterlyRecords.filter(q => q.status === 'manager_approved' && q.managerScore !== undefined);
    const overallManagerScore = approvedQuarters.length > 0
      ? Number((approvedQuarters.reduce((sum, q) => sum + (q.managerScore || 0), 0) / approvedQuarters.length).toFixed(2))
      : quarterScore;

    const isLastQuarterApproved = updatedQuarterlyRecords.some(q => q.quarterIndex === 4 && q.status === 'manager_approved');
    const isYearlyComplete = approvedQuarters.length === 4 || isLastQuarterApproved;

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'quarterly',
      quarterly_records: updatedQuarterlyRecords,
      managerScore: overallManagerScore,
      managerReviewedAt: new Date().toISOString(),
      managerRemarks: managerRemarks || resp.managerRemarks || '',
      status: isYearlyComplete ? 'approved' : 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly Evaluation: Reopen Quarterly Milestone by Manager (send back to employee for revision)
  async reopenYearlyQuarter(
    responseId: string,
    quarterIndex: number,
    reopenRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;
    let quarterlyRecords: YearlyQuarterRecord[] = resp.quarterly_records || [];
    if (!quarterlyRecords || quarterlyRecords.length === 0) {
      throw new Error('No quarterly records found for this yearly evaluation');
    }

    const updatedQuarterlyRecords = quarterlyRecords.map(q => {
      if (q.quarterIndex === quarterIndex) {
        return {
          ...q,
          status: 'pending_employee' as const,
          employeeRemarks: q.employeeRemarks || '',
          managerRemarks: reopenRemarks || q.managerRemarks || '',
          managerScore: undefined,
          managerApprovedAt: undefined
        };
      }
      return q;
    });

    const approvedQuarters = updatedQuarterlyRecords.filter(q => q.status === 'manager_approved' && q.managerScore !== undefined);
    const overallManagerScore = approvedQuarters.length > 0
      ? Number((approvedQuarters.reduce((sum, q) => sum + (q.managerScore || 0), 0) / approvedQuarters.length).toFixed(2))
      : undefined;

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'quarterly',
      quarterly_records: updatedQuarterlyRecords,
      managerScore: overallManagerScore,
      status: 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Submit Daily Milestone Actuals by Employee
  async submitYearlyDailyActuals(
    responseId: string,
    dayIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    let dailyRecords: YearlyDailyRecord[] = resp.daily_records || [];
    if (!dailyRecords || dailyRecords.length === 0) {
      if (resp.startDate && resp.endDate) {
        dailyRecords = initializeYearlyDailyRecords(resp.startDate, resp.endDate);
      }
    }

    // Calculate day employee score based on categories & kpiEntries
    let dayScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      dayScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    dayScore = Number(Math.min(100, dayScore).toFixed(2));

    const updatedDailyRecords = dailyRecords.map(d => {
      if (d.dayIndex === dayIndex) {
        return {
          ...d,
          status: 'submitted_to_manager' as const,
          employeeSubmittedAt: new Date().toISOString(),
          employeeScore: dayScore,
          employeeRemarks: employeeRemarks || '',
          categories: d.categories && d.categories.length > 0 ? d.categories : categories,
          kpiEntries: { ...d.kpiEntries, ...kpiEntries }
        };
      }
      return d;
    });

    const submittedOrApproved = updatedDailyRecords.filter(d => d.employeeScore !== undefined && d.status !== 'pending_employee');
    const overallEmployeeScore = submittedOrApproved.length > 0
      ? Number((submittedOrApproved.reduce((sum, d) => sum + (d.employeeScore || 0), 0) / submittedOrApproved.length).toFixed(2))
      : dayScore;

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'daily',
      daily_records: updatedDailyRecords,
      employeeOverallScore: overallEmployeeScore,
      status: 'manager_review',
      employeeSubmittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Approve Daily Milestone Score by Manager
  async approveYearlyDailyScore(
    responseId: string,
    dayIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    managerRemarks?: string,
    explicitCategories?: KPICategory[],
    explicitScore?: number
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = explicitCategories && explicitCategories.length > 0
      ? explicitCategories
      : (resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES);

    let dailyRecords: YearlyDailyRecord[] = resp.daily_records || [];
    if (!dailyRecords || dailyRecords.length === 0) {
      if (resp.startDate && resp.endDate) {
        dailyRecords = initializeYearlyDailyRecords(resp.startDate, resp.endDate);
      }
    }

    // Calculate day manager score based on explicitScore or categories & kpiEntries
    let dayScore = 0;
    if (explicitScore !== undefined && !isNaN(explicitScore) && explicitScore !== null) {
      dayScore = Number(Math.min(100, explicitScore).toFixed(2));
    } else {
      categories.forEach(cat => {
        let rawCat = 0;
        cat.kpis.forEach(kpi => {
          const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
          if (entry?.isWaived || (entry as any)?.fullCreditGranted) {
            rawCat += (Number(kpi.targetScore ?? kpi.weightage) || 0);
          } else {
            const mgrActual = entry?.managerActualValue ?? entry?.manager_actual_pm ?? entry?.actualValue ?? '';
            const calc = calculateKPIScore(kpi, mgrActual);
            rawCat += calc.earnedScore;
          }
        });
        dayScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
      });
      dayScore = Number(Math.min(100, dayScore).toFixed(2));
    }

    const updatedDailyRecords = dailyRecords.map(d => {
      if (d.dayIndex === dayIndex) {
        return {
          ...d,
          status: 'manager_approved' as const,
          managerApprovedAt: new Date().toISOString(),
          managerScore: dayScore,
          managerRemarks: managerRemarks || '',
          categories: d.categories && d.categories.length > 0 ? d.categories : categories,
          kpiEntries: { ...d.kpiEntries, ...kpiEntries }
        };
      }
      return d;
    });

    const approvedDays = updatedDailyRecords.filter(d => d.status === 'manager_approved' && d.managerScore !== undefined);
    const overallManagerScore = approvedDays.length > 0
      ? Number((approvedDays.reduce((sum, d) => sum + (d.managerScore || 0), 0) / approvedDays.length).toFixed(2))
      : dayScore;

    const isAllApproved = updatedDailyRecords.length > 0 && approvedDays.length === updatedDailyRecords.length;

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'daily',
      daily_records: updatedDailyRecords,
      managerScore: overallManagerScore,
      managerReviewedAt: new Date().toISOString(),
      managerRemarks: managerRemarks || resp.managerRemarks || '',
      status: isAllApproved ? 'approved' : 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Reopen Daily Milestone by Manager (send back to employee for revision)
  async reopenYearlyDaily(
    responseId: string,
    dayIndex: number,
    reopenRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;
    let dailyRecords: YearlyDailyRecord[] = resp.daily_records || [];
    if (!dailyRecords || dailyRecords.length === 0) {
      throw new Error('No daily records found for this evaluation');
    }

    const updatedDailyRecords = dailyRecords.map(d => {
      if (d.dayIndex === dayIndex) {
        return {
          ...d,
          status: 'pending_employee' as const,
          employeeRemarks: d.employeeRemarks || '',
          managerRemarks: reopenRemarks || d.managerRemarks || '',
          managerScore: undefined,
          managerApprovedAt: undefined
        };
      }
      return d;
    });

    const approvedDays = updatedDailyRecords.filter(d => d.status === 'manager_approved' && d.managerScore !== undefined);
    const overallManagerScore = approvedDays.length > 0
      ? Number((approvedDays.reduce((sum, d) => sum + (d.managerScore || 0), 0) / approvedDays.length).toFixed(2))
      : undefined;

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'daily',
      daily_records: updatedDailyRecords,
      managerScore: overallManagerScore,
      status: 'employee_in_progress',
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Standalone Evaluation: Save Draft by Employee (keeps status as pending / draft, does NOT submit to manager)
  async saveEmployeeDraft(
    responseId: string,
    kpiInputs: Record<string, any>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    // Calculate score
    let overallScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const item = kpiInputs[kpi.id] || (kpi.name ? kpiInputs[kpi.name] : null);
        const actualVal = item?.actualValue ?? item?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      overallScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    overallScore = Number(Math.min(100, overallScore).toFixed(2));

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      kpiResponses: { ...resp.kpiResponses, ...kpiInputs },
      employeeOverallScore: overallScore,
      employeeRemarks: employeeRemarks !== undefined ? employeeRemarks : resp.employeeRemarks,
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);
    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) localResponses[localIdx] = updated;
    else localResponses.push(updated);
    this.saveResponsesLocal(localResponses);
    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Save Quarterly Milestone Draft by Employee
  async saveYearlyQuarterDraft(
    responseId: string,
    quarterIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    let baseYear = new Date().getFullYear();
    if (resp.startDate) {
      baseYear = new Date(resp.startDate).getFullYear();
    } else if (resp.periodName) {
      const match = resp.periodName.match(/\\b(20\\d\\d)\\b/);
      if (match) baseYear = parseInt(match[1], 10);
    }

    let quarterlyRecords: YearlyQuarterRecord[] = resp.quarterly_records || [];
    if (!quarterlyRecords || quarterlyRecords.length === 0) {
      quarterlyRecords = initializeYearlyQuarterlyRecords(baseYear, resp.startDate, resp.endDate);
    }

    let quarterScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      quarterScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    quarterScore = Number(Math.min(100, quarterScore).toFixed(2));

    const updatedQuarterlyRecords = quarterlyRecords.map(q => {
      if (q.quarterIndex === quarterIndex) {
        return {
          ...q,
          status: (q.status === 'submitted_to_manager' || q.status === 'manager_approved') ? q.status : ('pending_employee' as const),
          employeeScore: quarterScore,
          employeeRemarks: employeeRemarks || q.employeeRemarks || '',
          kpiEntries: { ...q.kpiEntries, ...kpiEntries }
        };
      }
      return q;
    });

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'quarterly',
      quarterly_records: updatedQuarterlyRecords,
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);
    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) localResponses[localIdx] = updated;
    else localResponses.push(updated);
    this.saveResponsesLocal(localResponses);
    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Save Daily Milestone Draft by Employee (stays pending_employee)
  async saveYearlyDailyDraft(
    responseId: string,
    dayIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;

    let dailyRecords: YearlyDailyRecord[] = resp.daily_records || [];
    if (!dailyRecords || dailyRecords.length === 0) {
      if (resp.startDate && resp.endDate) {
        dailyRecords = initializeYearlyDailyRecords(resp.startDate, resp.endDate);
      }
    }

    // Calculate day employee score based on categories & kpiEntries
    let dayScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      dayScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    dayScore = Number(Math.min(100, dayScore).toFixed(2));

    const updatedDailyRecords = dailyRecords.map(d => {
      if (d.dayIndex === dayIndex) {
        return {
          ...d,
          // Keep status as pending_employee so it is NOT submitted to manager yet!
          status: (d.status === 'submitted_to_manager' || d.status === 'manager_approved') ? d.status : ('pending_employee' as const),
          employeeScore: dayScore,
          employeeRemarks: employeeRemarks || d.employeeRemarks || '',
          kpiEntries: { ...d.kpiEntries, ...kpiEntries }
        };
      }
      return d;
    });

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'daily',
      daily_records: updatedDailyRecords,
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);

    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) {
      localResponses[localIdx] = updated;
    } else {
      localResponses.push(updated);
    }
    this.saveResponsesLocal(localResponses);

    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Save Weekly Milestone Draft by Employee
  async saveYearlyWeekDraft(
    responseId: string,
    weekIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;
    let weeklyRecords: YearlyWeekRecord[] = resp.weekly_records || [];

    let weekScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      weekScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    weekScore = Number(Math.min(100, weekScore).toFixed(2));

    const updatedWeeklyRecords = weeklyRecords.map(w => {
      if (w.weekIndex === weekIndex) {
        return {
          ...w,
          status: (w.status === 'submitted_to_manager' || w.status === 'manager_approved') ? w.status : ('pending_employee' as const),
          employeeScore: weekScore,
          employeeRemarks: employeeRemarks || w.employeeRemarks || '',
          kpiEntries: { ...w.kpiEntries, ...kpiEntries }
        };
      }
      return w;
    });

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'weekly',
      weekly_records: updatedWeeklyRecords,
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);
    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) localResponses[localIdx] = updated;
    else localResponses.push(updated);
    this.saveResponsesLocal(localResponses);
    return updated;
  },

  // Yearly / Multi-Stage Evaluation: Save Monthly Milestone Draft by Employee
  async saveYearlyMonthDraft(
    responseId: string,
    monthIndex: number,
    kpiEntries: Record<string, YearlyMonthKPIEntry>,
    employeeRemarks?: string
  ): Promise<EvaluationResponse> {
    const remoteData = await this.fetchRemoteEvaluationData();
    const responses = remoteData.responses && remoteData.responses.length > 0 ? remoteData.responses : this.getResponses();
    let index = responses.findIndex(r => r.id === responseId);
    if (index === -1) {
      index = responses.findIndex(r => r.id.includes(responseId) || responseId.includes(r.id));
    }
    if (index === -1) throw new Error('Evaluation response not found');

    const resp = responses[index];
    const categories: KPICategory[] = resp.categories && resp.categories.length > 0 ? resp.categories : DEFAULT_KPI_CATEGORIES;
    let monthlyRecords: YearlyMonthRecord[] = resp.monthly_records || [];

    let monthScore = 0;
    categories.forEach(cat => {
      let rawCat = 0;
      cat.kpis.forEach(kpi => {
        const entry = kpiEntries[kpi.id] || (kpi.name ? kpiEntries[kpi.name] : null);
        const actualVal = entry?.actualValue ?? entry?.actual_value ?? '';
        const calc = calculateKPIScore(kpi, actualVal);
        rawCat += calc.earnedScore;
      });
      monthScore += calculateCategoryEarned(Number(cat.weightage) || 0, cat.kpis, rawCat);
    });
    monthScore = Number(Math.min(100, monthScore).toFixed(2));

    const updatedMonthlyRecords = monthlyRecords.map(m => {
      if (m.monthIndex === monthIndex) {
        return {
          ...m,
          status: (m.status === 'submitted_to_manager' || m.status === 'manager_approved') ? m.status : ('pending_employee' as const),
          employeeScore: monthScore,
          employeeRemarks: employeeRemarks || m.employeeRemarks || '',
          kpiEntries: { ...m.kpiEntries, ...kpiEntries }
        };
      }
      return m;
    });

    const updated: EvaluationResponse = {
      ...resp,
      categories,
      milestone_frequency: 'monthly',
      monthly_records: updatedMonthlyRecords,
      updatedAt: new Date().toISOString()
    };

    await this.saveResponses([updated]);
    const localResponses = this.getResponses();
    const localIdx = localResponses.findIndex(r => r.id === updated.id);
    if (localIdx >= 0) localResponses[localIdx] = updated;
    else localResponses.push(updated);
    this.saveResponsesLocal(localResponses);
    return updated;
  }
};


