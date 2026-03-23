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

const totalUsersConfigured = getEnvInt("TARGET_USERS", 150);
const iterationsConfigured = getEnvInt("ITERATIONS", 1);
const sleepConfig = getEnvInt("SLEEP_SECONDS", 3);
const joinJitterMaxSeconds = getEnvInt("JOIN_JITTER_MAX_SECONDS", 20);
const proctoringIntervalSeconds = getEnvInt("PROCTOR_INTERVAL_SECONDS", 30);
const examDurationMinutes = getEnvInt("EXAM_DURATION_MINUTES", 35);
const minUserSessionMinutes = getEnvInt("MIN_USER_SESSION_MINUTES", 20);
const maxUserSessionMinutes = getEnvInt("MAX_USER_SESSION_MINUTES", 40);
const enableVariableSessionDuration = getEnvBool(
    "ENABLE_VARIABLE_SESSION_DURATION",
    true
);
const scenarioMaxDuration = __ENV.MAX_DURATION || "75m";
const gracefulStop = __ENV.GRACEFUL_STOP || "2m";
const httpReqFailedRateThreshold =
    __ENV.HTTP_REQ_FAILED_RATE_THRESHOLD || "rate<0.02";
const checkRateThreshold = __ENV.CHECK_RATE_THRESHOLD || "rate>0.98";
const httpReqDurationP95Ms = getEnvInt("HTTP_REQ_DURATION_P95_MS", 7000);
const logEffectiveConfig = getEnvBool("LOG_EFFECTIVE_CONFIG", false);

const cohortStartTimes = ["0s", "2m", "5m", "9m", "14m"];
const cohortWeights = [0.15, 0.2, 0.25, 0.2, 0.2];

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

const fileContent = open("classroom-test-users-token.csv"); // Read CSV file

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
            console.error(`🚨 DUPLICATE TOKEN IN CSV: ${token}`);
            hasDuplicate = true;
        }
        tokenSet.add(token);
    }

    if (hasDuplicate) {
        throw new Error("Load test stopped: duplicate tokens found in CSV.");
    }

    let now = new Date();
    isoDate = new Date(
        now.getTime() - now.getTimezoneOffset() * 60000
    ).toISOString();

    if (logEffectiveConfig) {
        console.log(
            `[config] PROCTOR_INTERVAL_SECONDS=${proctoringIntervalSeconds}, REQUEST_TIMEOUT_SECONDS=n/a, MAX_DURATION=${scenarioMaxDuration}`
        );
    }

    return { isoDate };
}

// export let options = {
//     stages: [
//         { duration: "1m", target: 1 }, // Ramp up to 1 VU in 1 minute
//         { duration: "2m", target: 3 }, // Ramp up to 3 VUs in 1 minute
//         { duration: "2m", target: 5 }, // Ramp up to 5 VUs in 2 minutes
//         { duration: "5m", target: 5 }, // Hold at 5 VUs for 5 minutes
//         { duration: "1m", target: 2 }, // Ramp down to 2 VUs in 1 minute
//         { duration: "1m", target: 0 }, // Ramp down to 0 VUs in 1 minute
//     ],
// };

// Stagger user arrivals to mimic real exam joins instead of all users starting at once.
export let options = {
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
    },
};
// Default function to run the tests sequentially when scenarios are not used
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

    let user = parsedData[vuIndex]; // Directly assign a unique user per VU
    let token = user.access_token.trim() || "MISSING_TOKEN";
    let id_token = user.id_token?.trim() || "MISSING_ID_TOKEN";

    // console.log(`VU ${__VU} using access_token: ${token}`);

    const isoDate = data.isoDate;
    group(
        `Main Group VU ${totalUsersConfigured} and ITER ${iterationsConfigured}` +
            isoDate,
        () => {
            const quizId = fetchQuiz(token, id_token);

            if (!quizId) {
                console.error(`ERROR: Missing quizId for VU ${__VU}`);
                return;
            }

            microphoneTest(token, id_token, quizId);
            sleep(sleepConfig);

            videoTest(token, id_token, quizId);
            sleep(sleepConfig);

            screenViolation(token, id_token, quizId);
            sleep(sleepConfig);

            const requestedSessionSeconds =
                Math.min(getUserSessionDurationMinutes(), examDurationMinutes) *
                60;
            const examEndAt = Date.now() + requestedSessionSeconds * 1000;

            while (Date.now() < examEndAt) {
                proctorTest(token, id_token, quizId);

                if (Date.now() >= examEndAt) {
                    break;
                }

                sleep(proctoringIntervalSeconds);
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
        // "summary.json": JSON.stringify(data),
    };
}
