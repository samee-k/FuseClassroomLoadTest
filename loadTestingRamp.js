import { group, sleep } from "k6";
import { textSummary } from "https://jslib.k6.io/k6-summary/0.0.1/index.js";
import { htmlReport } from "https://raw.githubusercontent.com/benc-uk/k6-reporter/main/dist/bundle.js";
import papaparse from "https://jslib.k6.io/papaparse/5.1.1/index.js";

// Script Imports
import { microphoneTest } from "./scripts/microphoneTest.js";
import { videoTest } from "./scripts/videoTest.js";
import { screenViolation } from "./scripts/screenViolation.js";
import { proctorTest } from "./scripts/proctoringTest.js";
import { fetchQuiz } from "./scripts/get-apis/fetchQuiz.js";

// --- Configuration ---
const vusConfigured = 150;
const sleepConfig = 15; 

/**
 * Helper: Generates a random sleep time to avoid "thundering herd" behavior
 * @param {number} baseSleep - The target sleep time in seconds
 * @param {number} jitterPercent - Variance (0.2 = +/- 20%)
 */
function randomSleep(baseSleep, jitterPercent = 0.2) {
    const min = baseSleep * (1 - jitterPercent);
    const max = baseSleep * (1 + jitterPercent);
    const duration = Math.random() * (max - min) + min;
    sleep(duration);
}

const fileContent = open("classroom-test-users-token.csv");
const parsedData = papaparse
    .parse(fileContent, { header: true, skipEmptyLines: true })
    .data.filter(row => row.access_token && row.access_token.trim().length > 0);

export let options = {
    stages: [
        { duration: "2m", target: 150 }, // Ramp up to 150 users over 2 minutes
        { duration: "5m", target: 150 }, // Stay at 150 users for 5 minutes
        { duration: "1m", target: 0 },   // Ramp down to 0
    ],
    thresholds: {
        http_req_failed: ["rate<0.01"], // Error rate should be less than 1%
    },
};

export function setup() {
    // Duplicate token check
    const tokenSet = new Set();
    for (const user of parsedData) {
        const token = user.access_token.trim();
        if (tokenSet.has(token)) throw new Error(`🚨 DUPLICATE TOKEN: ${token}`);
        tokenSet.add(token);
    }

    let now = new Date();
    return { isoDate: new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString() };
}

export default function (data) {
    // Use __VU (1-indexed) to pick a unique user from the CSV
    let vuIndex = (__VU - 1) % parsedData.length; 
    let user = parsedData[vuIndex];
    let token = user.access_token.trim();
    let id_token = user.id_token?.trim() || "MISSING_ID_TOKEN";

    group(`User Flow - VU ${__VU}`, () => {
        // Initial "thinking time" before starting
        randomSleep(3, 0.5); 

        const quizId = fetchQuiz(token, id_token);

        microphoneTest(token, id_token, quizId);
        randomSleep(sleepConfig); // ~15s sleep with jitter

        videoTest(token, id_token, quizId);
        randomSleep(sleepConfig);

        screenViolation(token, id_token, quizId);
        randomSleep(sleepConfig);

        proctorTest(token, id_token, quizId);
        randomSleep(2); // Short final sleep before finishing iteration
    });
}

export function handleSummary(data) {
    const timestamp = new Date().toISOString().replace(/:/g, "-").split(".")[0];
    const reportName = `./report/report_VUs${vusConfigured}_${timestamp}.html`;

    return {
        [reportName]: htmlReport(data),
        stdout: textSummary(data, { indent: " ", enableColors: true }),
    };
}