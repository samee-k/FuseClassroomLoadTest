// main.js
import { microphoneTest } from "./scripts/microphoneTest.js";
import { videoTest } from "./scripts/videoTest.js";
import { screenViolation } from "./scripts/screenViolation.js";

import { group, sleep } from "k6";
import exec from "k6/execution";
import { textSummary } from "https://jslib.k6.io/k6-summary/0.0.1/index.js";
import { htmlReport } from "https://raw.githubusercontent.com/benc-uk/k6-reporter/main/dist/bundle.js";
import papaparse from "https://jslib.k6.io/papaparse/5.1.1/index.js";
import { proctorTest } from "./scripts/proctoringTest.js";
import { fetchQuiz } from "./scripts/get-apis/fetchQuiz.js";

function getEnvInt(name, fallback) {
    const raw = __ENV[name];
    if (raw === undefined || raw === null) {
        return fallback;
    }

    const normalized = String(raw).trim();
    if (normalized.length === 0) {
        return fallback;
    }

    const parsed = parseInt(normalized, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function getEnvBool(name, fallback) {
    const raw = __ENV[name];
    if (!raw) {
        return fallback;
    }

    return raw.toLowerCase() === "true";
}

function parseDurationToSeconds(value) {
    if (!value || typeof value !== "string") {
        return 0;
    }

    const trimmed = value.trim();
    const match = trimmed.match(/^(\d+)([smh])$/i);
    if (!match) {
        return 0;
    }

    const amount = parseInt(match[1], 10);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(amount) || amount < 0) {
        return 0;
    }

    if (unit === "h") {
        return amount * 3600;
    }

    if (unit === "m") {
        return amount * 60;
    }

    return amount;
}

const totalUsersConfigured = getEnvInt("TARGET_USERS", 230);
const iterationsConfigured = getEnvInt("ITERATIONS", 1);
const sleepConfig = getEnvInt("SLEEP_SECONDS", 5);
const joinJitterMaxSeconds = getEnvInt("JOIN_JITTER_MAX_SECONDS", 30);
const proctoringIntervalSeconds = getEnvInt("PROCTOR_INTERVAL_SECONDS", 30);
const proctoringIntervalJitterSeconds = getEnvInt(
    "PROCTOR_INTERVAL_JITTER_SECONDS",
    2
);
const examDurationMinutes = getEnvInt("EXAM_DURATION_MINUTES", 8);
const minUserSessionMinutes = getEnvInt("MIN_USER_SESSION_MINUTES", 5);
const maxUserSessionMinutes = getEnvInt("MAX_USER_SESSION_MINUTES", 8);
const enableVariableSessionDuration = getEnvBool(
    "ENABLE_VARIABLE_SESSION_DURATION",
    true
);
const requestTimeoutSeconds = Math.max(
    10,
    getEnvInt("REQUEST_TIMEOUT_SECONDS", 60)
);
const gracefulStop = __ENV.GRACEFUL_STOP || "30s";
const httpReqFailedRateThreshold =
    __ENV.HTTP_REQ_FAILED_RATE_THRESHOLD || "rate<0.02";
const checkRateThreshold = __ENV.CHECK_RATE_THRESHOLD || "rate>0.98";
const httpReqDurationP95Ms = getEnvInt("HTTP_REQ_DURATION_P95_MS", 7000);
const proctorHttpReqDurationP95Ms = getEnvInt(
    "PROCTOR_HTTP_REQ_DURATION_P95_MS",
    50000
);
const discardResponseBodies = getEnvBool("DISCARD_RESPONSE_BODIES", true);
const logEffectiveConfig = getEnvBool("LOG_EFFECTIVE_CONFIG", false);
const enableProctorLoop = getEnvBool("ENABLE_PROCTOR_LOOP", true);
const fastCohortRamp = getEnvBool("FAST_COHORT_RAMP", false);
const allCohortsAtOnce = getEnvBool("ALL_COHORTS_AT_ONCE", false);
const runEntryChecks = getEnvBool("RUN_ENTRY_CHECKS", true);

const cohortStartTimes = allCohortsAtOnce
        ? ["0s", "0s", "0s", "0s", "0s"]
        : fastCohortRamp
            ? ["0s", "15s", "30s", "45s", "55s"]
            : ["0s", "1m", "2m", "3m", "4m"];
const cohortWeights = [0.15, 0.2, 0.25, 0.2, 0.2];

const maxCohortStartSeconds = Math.max(
    ...cohortStartTimes.map((value) => parseDurationToSeconds(value))
);
const estimatedWorstCaseSeconds =
    maxCohortStartSeconds +
    joinJitterMaxSeconds +
    examDurationMinutes * 60 +
    3 * requestTimeoutSeconds +
    180;
const defaultScenarioMaxDurationMinutes = Math.max(
    20,
    Math.ceil(estimatedWorstCaseSeconds / 60)
);
const scenarioMaxDuration =
    __ENV.MAX_DURATION || `${defaultScenarioMaxDurationMinutes}m`;

function buildCohorts(totalUsers) {
    const safeTotal = Math.max(1, totalUsers);
    const cohorts = cohortWeights.map((weight, index) => ({
        name: `cohort_${index + 1}`,
        vus: Math.floor(safeTotal * weight),
        startTime: cohortStartTimes[index],
    }));

    const assigned = cohorts.reduce((sum, cohort) => sum + cohort.vus, 0);
    let remainder = safeTotal - assigned;
    let pointer = 0;

    while (remainder > 0) {
        cohorts[pointer % cohorts.length].vus += 1;
        pointer += 1;
        remainder -= 1;
    }

    return cohorts;
}

function getUserSessionDurationMinutes() {
    if (!enableVariableSessionDuration) {
        return examDurationMinutes;
    }

    const safeMin = Math.max(1, minUserSessionMinutes);
    const safeMax = Math.max(safeMin, maxUserSessionMinutes);
    return Math.floor(Math.random() * (safeMax - safeMin + 1)) + safeMin;
}

const rampupCohortDefinitions = buildCohorts(totalUsersConfigured);

let isoDate;

const fileContent = open("classroom-test-users-token.csv");
const parsedData = papaparse
    .parse(fileContent, { header: true, skipEmptyLines: true })
    .data.filter(
        (row) => row.access_token && row.access_token.trim().length > 0
    );

export function setup() {
    if (parsedData.length < totalUsersConfigured) {
        throw new Error(
            `Insufficient tokens: need ${totalUsersConfigured}, found ${parsedData.length}.`
        );
    }

    const tokenSet = new Set();
    let hasDuplicate = false;

    for (const user of parsedData) {
        const token = user.access_token.trim();
        if (tokenSet.has(token)) {
            console.error(`DUPLICATE TOKEN IN CSV: ${token}`);
            hasDuplicate = true;
        }
        tokenSet.add(token);
    }

    if (hasDuplicate) {
        throw new Error("Load test stopped: duplicate tokens found in CSV.");
    }

    const now = new Date();
    isoDate = new Date(
        now.getTime() - now.getTimezoneOffset() * 60000
    ).toISOString();

    if (logEffectiveConfig) {
        console.log(
            `[config] PROCTOR_INTERVAL_SECONDS=${proctoringIntervalSeconds}, PROCTOR_INTERVAL_JITTER_SECONDS=${proctoringIntervalJitterSeconds}, REQUEST_TIMEOUT_SECONDS=${requestTimeoutSeconds}, ENABLE_PROCTOR_LOOP=${enableProctorLoop}, FAST_COHORT_RAMP=${fastCohortRamp}, ALL_COHORTS_AT_ONCE=${allCohortsAtOnce}, RUN_ENTRY_CHECKS=${runEntryChecks}, MAX_DURATION=${scenarioMaxDuration}`
        );
    }

    return { isoDate };
}

// Stagger user arrivals to mimic real exam joins instead of all users starting at once.
export const options = {
    scenarios: Object.fromEntries(
        rampupCohortDefinitions
            .filter((cohort) => cohort.vus > 0)
            .map((cohort) => [
                cohort.name,
                {
                    executor: "per-vu-iterations",
                    vus: cohort.vus,
                    iterations: iterationsConfigured,
                    maxDuration: scenarioMaxDuration,
                    startTime: cohort.startTime,
                    gracefulStop,
                },
            ])
    ),
    thresholds: {
        http_req_failed: [httpReqFailedRateThreshold],
        checks: [checkRateThreshold],
        http_req_duration: [`p(95)<${Math.max(1, httpReqDurationP95Ms)}`],
        "http_req_duration{api:proctoring-test}": [
            `p(95)<${Math.max(1, proctorHttpReqDurationP95Ms)}`,
        ],
    },
    discardResponseBodies,
};

export default function (data) {
    // idInTest is stable across scenarios and avoids token collisions in multi-scenario runs.
    const vuIndex = exec.vu.idInTest - 1;

    if (__ITER === 0 && joinJitterMaxSeconds > 0) {
        sleep(Math.random() * joinJitterMaxSeconds);
    }

    if (vuIndex >= parsedData.length) {
        console.error(`ERROR: Not enough unique tokens for VU ${__VU}`);
        return;
    }

    const user = parsedData[vuIndex];
    const token = user.access_token.trim() || "MISSING_TOKEN";
    const id_token = user.id_token?.trim() || "MISSING_ID_TOKEN";

    const groupIsoDate = data.isoDate;
    group(
        `Main Group VU ${totalUsersConfigured} and ITER ${iterationsConfigured}${groupIsoDate}`,
        () => {
            const quizId = fetchQuiz(token, id_token);

            if (!quizId) {
                console.error(`ERROR: Missing quizId for VU ${__VU}`);
                return;
            }

            // One-time exam entry checks.
            if (runEntryChecks) {
                microphoneTest(token, id_token, quizId);
                sleep(sleepConfig);

                videoTest(token, id_token, quizId);
                sleep(sleepConfig);

                screenViolation(token, id_token, quizId);
                sleep(sleepConfig);
            }

            // Long-running in-exam proctoring cadence.
            if (enableProctorLoop) {
                const requestedSessionSeconds =
                    Math.min(getUserSessionDurationMinutes(), examDurationMinutes) *
                    60;
                const examEndAt = Date.now() + requestedSessionSeconds * 1000;

                while (Date.now() < examEndAt) {
                    proctorTest(token, id_token, quizId);

                    if (Date.now() >= examEndAt) {
                        break;
                    }

                    const intervalJitter =
                        proctoringIntervalJitterSeconds > 0
                            ? Math.random() * proctoringIntervalJitterSeconds
                            : 0;
                    sleep(proctoringIntervalSeconds + intervalJitter);
                }
            }
        }
    );
}

export function handleSummary(data) {
    const now = new Date();
    const timestamp = now.toISOString().replace(/:/g, "-").split(".")[0];

    return {
        [`./report/report_VUs${totalUsersConfigured}_ITER${iterationsConfigured}_${timestamp}.html`]:
            htmlReport(data),
        stdout: textSummary(data, { indent: " ", enableColors: true }),
    };
}
