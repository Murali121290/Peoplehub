/**
 * Shared helpers for matching reporting managers and resolving recursive reporting trees.
 * Uses `reporting_manager_id` (employee_id) whenever available to avoid collisions
 * between managers who share the exact same full name, with name-based fallback
 * for legacy records that do not yet have `reporting_manager_id` populated.
 */

export const normalizeName = (val: string | null | undefined): string =>
  (val || "").replace(/\s+/g, " ").trim().toLowerCase();

export const checkManagerMatch = (
  reportingManager: string | null | undefined,
  managerFullName: string | null | undefined
): boolean => {
  if (!reportingManager || !managerFullName) return false;
  const repManagerClean = normalizeName(reportingManager);
  const managerName = normalizeName(managerFullName);

  if (repManagerClean === managerName) return true;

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

const getEmployeeFullName = (emp: any): string =>
  `${emp?.first_name || ""} ${emp?.last_name || ""}`.trim() || emp?.name || "";

const isEmployeeReportingTo = (
  emp: any,
  managerName: string,
  managerEmployeeId?: string | number | null
): boolean => {
  const empMgrId = String(emp?.reporting_manager_id || "").trim().toLowerCase();
  const mgrId = String(managerEmployeeId || "").trim().toLowerCase();

  if (empMgrId && mgrId) {
    return empMgrId === mgrId;
  }

  return checkManagerMatch(emp?.reporting_manager, managerName);
};

export const getRecursiveReportingIdentifiers = (
  managerFullName: string,
  employeesList: any[],
  managerEmployeeId?: string | number | null
): Set<string> => {
  const allowed = new Set<string>();
  if ((!managerFullName && !managerEmployeeId) || !employeesList.length) return allowed;

  let rootMgrId = managerEmployeeId ? String(managerEmployeeId).trim() : "";
  if (!rootMgrId && managerFullName) {
    const cleanTarget = normalizeName(managerFullName);
    const matchingManagers = employeesList.filter(
      (e) => e?.employee_id && normalizeName(getEmployeeFullName(e)) === cleanTarget
    );
    if (matchingManagers.length === 1) {
      rootMgrId = String(matchingManagers[0].employee_id).trim();
    }
  }

  interface QueueItem {
    name: string;
    employeeId?: string;
  }

  const queue: QueueItem[] = [{ name: managerFullName, employeeId: rootMgrId || undefined }];
  const visitedManagers = new Set<string>([
    rootMgrId ? `id:${rootMgrId.toLowerCase()}` : `name:${normalizeName(managerFullName)}`,
  ]);

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const emp of employeesList) {
      if (isEmployeeReportingTo(emp, current.name, current.employeeId)) {
        const empFullName = getEmployeeFullName(emp);
        const empIdStr = emp?.employee_id ? String(emp.employee_id).trim() : "";

        if (empIdStr) allowed.add(empIdStr.toLowerCase());
        if (empFullName) allowed.add(empFullName.toLowerCase());

        const visitKey = empIdStr
          ? `id:${empIdStr.toLowerCase()}`
          : `name:${normalizeName(empFullName)}`;

        if ((empIdStr || empFullName) && !visitedManagers.has(visitKey)) {
          visitedManagers.add(visitKey);
          queue.push({ name: empFullName, employeeId: empIdStr || undefined });
        }
      }
    }
  }

  return allowed;
};

/**
 * Checks whether a request (leave, permission, shift, WFH, ODW) belongs to
 * a manager's direct or recursive reporting tree.
 * When `employeesList` has `reporting_manager_id` for the requester, it prevents
 * false-positive direct matches between managers who share the same full name.
 */
export const isRequestUnderManager = (
  req: any,
  user: { full_name?: string; employee_id?: string | number } | null | undefined,
  reportingIdentifiers: Set<string>,
  employeesList: any[] = [],
  options: { checkHandover?: boolean } = {}
): boolean => {
  const userFullName = user?.full_name || "";
  const userEmpId = user?.employee_id ? String(user.employee_id).trim().toLowerCase() : "";

  const reqEmpId = req?.employee_id ? String(req.employee_id).trim().toLowerCase() : "";
  const reqEmpName = normalizeName(req?.employee_name);

  const empRecord = reqEmpId
    ? employeesList.find((e) => String(e?.employee_id || "").trim().toLowerCase() === reqEmpId)
    : undefined;

  const empMgrId = empRecord?.reporting_manager_id
    ? String(empRecord.reporting_manager_id).trim().toLowerCase()
    : "";

  let isDirectManager = false;
  if (empMgrId && userEmpId) {
    isDirectManager = empMgrId === userEmpId;
  } else {
    isDirectManager = checkManagerMatch(req?.reporting_manager, userFullName);
  }

  if (!isDirectManager && options.checkHandover && req?.handover_to) {
    isDirectManager = checkManagerMatch(req.handover_to, userFullName);
  }

  const isRecursiveReport = reqEmpId
    ? reportingIdentifiers.has(reqEmpId)
    : Boolean(reqEmpName && reportingIdentifiers.has(reqEmpName));

  return isDirectManager || isRecursiveReport;
};
