import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";
import papaparse from "https://jslib.k6.io/papaparse/5.1.1/index.js";
import { textSummary } from "https://jslib.k6.io/k6-summary/0.0.1/index.js";
import { BASE_URL, ORIGIN } from "./libs/config.js";

const fileContent = open("classroom-test-users-token.csv");
const parsedData = papaparse
    .parse(fileContent, { header: true, skipEmptyLines: true })
    .data.filter((row) => row.access_token && row.access_token.trim().length > 0);

const failedRequests = new Counter("direct_failed_requests");
const emptyResponseData = new Counter("direct_empty_response_data");

function getEnvInt(name, fallback) {
    const raw = __ENV[name];
    if (!raw) {
        return fallback;
    }

    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function getEnvBool(name, fallback) {
    const raw = __ENV[name];
    if (!raw) {
        return fallback;
    }

    return raw.toLowerCase() === "true";
}

const runMode = (__ENV.DIRECT_RUN_MODE || "concurrent").toLowerCase();
const directVus = getEnvInt("DIRECT_VUS", 80);
const directDuration = __ENV.DIRECT_DURATION || "20m";
const targetRps = getEnvInt("DIRECT_TARGET_RPS", 40);
const preAllocatedVus = getEnvInt("DIRECT_PREALLOCATED_VUS", 30);
const maxVus = getEnvInt("DIRECT_MAX_VUS", 120);
const thinkTimeSeconds = getEnvInt("DIRECT_SLEEP_SECONDS", 1);
const warmupJitterMaxSeconds = getEnvInt("DIRECT_JITTER_MAX_SECONDS", 3);
const includeQuizFetch = getEnvBool("DIRECT_INCLUDE_QUIZ_FETCH", true);
const discardResponseBodies = getEnvBool("DIRECT_DISCARD_RESPONSE_BODIES", true);

const endpointPath =
    __ENV.DIRECT_ENDPOINT_PATH ||
    "/api/v2/students/quiz?batchIds=&courseIds=&quizAttemptType=&quizType=EXAM&page=1&size=10";

function buildScenarios() {
    if (runMode === "arrival") {
        return {
            direct_arrival: {
                executor: "constant-arrival-rate",
                rate: Math.max(1, targetRps),
                timeUnit: "1s",
                duration: directDuration,
                preAllocatedVUs: Math.max(1, preAllocatedVus),
                maxVUs: Math.max(preAllocatedVus, maxVus),
            },
        };
    }

    return {
        direct_concurrent: {
            executor: "constant-vus",
            vus: Math.max(1, directVus),
            duration: directDuration,
        },
    };
}

export const options = {
    scenarios: buildScenarios(),
    thresholds: {
        http_req_failed: [__ENV.DIRECT_HTTP_REQ_FAILED_THRESHOLD || "rate<0.02"],
        http_req_duration: [
            __ENV.DIRECT_HTTP_REQ_DURATION_P95_THRESHOLD || "p(95)<3000",
        ],
        checks: [__ENV.DIRECT_CHECKS_THRESHOLD || "rate>0.98"],
    },
    discardResponseBodies,
};

export function setup() {
    if (parsedData.length === 0) {
        throw new Error("No usable tokens found in classroom-test-users-token.csv");
    }

    const tokenSet = new Set();
    for (const user of parsedData) {
        const token = user.access_token.trim();
        if (tokenSet.has(token)) {
            throw new Error("Duplicate access tokens found in CSV");
        }
        tokenSet.add(token);
    }

    console.log(
        `[direct-autoscale] mode=${runMode} users=${parsedData.length} endpoint=${endpointPath}`
    );

    return { userCount: parsedData.length };
}

function getUser() {
    const index = (__VU + __ITER) % parsedData.length;
    const user = parsedData[index];

    return {
        token: user.access_token.trim(),
        idToken: user.id_token?.trim() || "",
    };
}

export default function () {
    const { token, idToken } = getUser();

    const maxJitter = Math.max(0, warmupJitterMaxSeconds);
    if (__ITER === 0 && maxJitter > 0) {
        sleep(Math.random() * maxJitter);
    }

    const headers = {
        Authorization: token,
        idToken,
        Origin: ORIGIN,
        "Content-Type": "application/json",
    };

    const url = `${BASE_URL}${endpointPath}`;
    const res = http.get(url, {
        headers,
        tags: {
            api: "direct-autoscale",
            target: endpointPath,
            method: "GET",
        },
        timeout: __ENV.DIRECT_TIMEOUT || "30s",
    });

    const ok = check(res, {
        "direct endpoint status is 200": (r) => r.status === 200,
    });

    if (!ok) {
        failedRequests.add(1);
    }

    if (includeQuizFetch && !discardResponseBodies && res.status === 200) {
        const body = res.json();
        if (!body?.content?.length) {
            emptyResponseData.add(1);
        }
    }

    if (thinkTimeSeconds > 0) {
        sleep(thinkTimeSeconds);
    }
}

export function handleSummary(data) {
    return {
        stdout: textSummary(data, { indent: " ", enableColors: true }),
    };
}
