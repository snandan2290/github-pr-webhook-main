const crypto = require("crypto");
const { GoogleGenAI } = require('@google/genai'); // Import GoogleGenAI
const { GoogleAuth } = require('google-auth-library'); // Import GoogleAuth for service account authentication
const fetch = require('node-fetch'); // Import node-fetch
const { Headers } = fetch; // Use Headers from node-fetch

// Set fetch and Headers globally for compatibility with @google/genai
global.fetch = fetch;
global.Headers = Headers;

// Explicitly load the service account JSON file using GOOGLE_APPLICATION_CREDENTIALS
const auth = new GoogleAuth({
    keyFilename: process.env.GOOGLE_APPLICATION_CREDENTIALS, // Use the environment variable
    scopes: ['https://www.googleapis.com/auth/generative-language'] // Correct scope for Generative Language API
});
const ai = new GoogleGenAI({ auth }); // Use the authenticated client

function verifySignature(headers, body, secret) {
    const signatureHeader = headers["X-Hub-Signature-256"] ||
                            headers["x-hub-signature-256"];

    if (!signatureHeader) return false;

    const [, signature] = signatureHeader.split("=");

    const hmac = crypto.createHmac("sha256", secret);
    const digest = hmac.update(body).digest("hex");

    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signature));
}

async function analyzePRWithRAG(prData) {
    // Extract PR context
    const context = {
        title: prData.title,
        body: prData.body || "",
        author: prData.user.login,
        filesChanged: prData.changed_files,
        additions: prData.additions,
        deletions: prData.deletions,
        diff_url: prData.diff_url
    };

    // TODO: Fetch diff/files if needed
    // const diffContent = await fetchPRDiff(context.diff_url);

    // Build prompt for LLM
    const prompt = buildAnalysisPrompt(context);

    // TODO: Call your LLM API (OpenAI, Anthropic, etc.)
    const analysis = await callLLM(prompt);

    return {
        context,
        prompt,
        // analysis
    };
}

function buildAnalysisPrompt(context) {
    return `Analyze this Pull Request:

Title: ${context.title}
Author: ${context.author}
Description: ${context.body}

Statistics:
- Files changed: ${context.filesChanged}
- Lines added: ${context.additions}
- Lines deleted: ${context.deletions}

Please provide:
1. Summary of changes
2. Potential risks or concerns
3. Code quality assessment
4. Suggested improvements
5. Testing recommendations`;
}

async function fetchPRDiff(diffUrl) {
    // Fetch the actual diff content from GitHub
    const response = await fetch(diffUrl, {
        headers: {
            'Accept': 'application/vnd.github.v3.diff',
            'Authorization': `token ${process.env.GITHUB_TOKEN}`
        }
    });
    return await response.text();
}

async function callLLM(prompt) {
    console.log('Calling LLM with prompt:', prompt);
    try {
        const fs = require('fs');
        console.log('Service Account File Exists:', fs.existsSync('/var/task/gen-lang-client-0774882322-dc656c19ae66.json'));
        const response = await ai.models.generateContent({
            model: "gemini-2.0-flash",
            contents: prompt
        });

        console.log('LLM Response:', response.text);
        return response.text;
    } catch (error) {
        console.error('Error in callLLM:', error);
        throw error;
    }
}

async function processPullRequestEvent(payload) {
    if (payload.action !== "opened") {
        return {
            statusCode: 200,
            body: "Not a PR creation event",
        };
    }

    const prTitle = payload.pull_request.title;
    const prUser = payload.pull_request.user.login;

    console.log(`PR Created: ${prTitle} by ${prUser}`);

    // Perform RAG analysis
    try {
        const analysis = await analyzePRWithRAG(payload.pull_request);
        console.log('PR Analysis:', JSON.stringify(analysis, null, 2));

        // TODO: Post analysis as comment on the PR
        // await postCommentToPR(payload.pull_request, analysis);
    } catch (error) {
        console.error('Error analyzing PR:', error);
    }

    return {
        statusCode: 200,
        body: "PR creation event processed successfully",
    };
}

exports.handler = async (event) => {
    try {
        const payload = JSON.parse(event.body); // Parse the incoming webhook payload
        const response = await processPullRequestEvent(payload); // Process the event
        return {
            statusCode: 200,
            body: JSON.stringify(response),
        };
    } catch (error) {
        console.error('Error in Lambda handler:', error);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: 'Internal Server Error' }),
        };
    }
};

// Ensure other functions are also exported if needed
module.exports = {
    verifySignature,
    processPullRequestEvent,
    analyzePRWithRAG,
    fetchPRDiff,
    callLLM
};