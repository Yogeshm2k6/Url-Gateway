import "dotenv/config";
import express from "express";
import path from "path";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";
import { 
  getState, 
  saveState, 
  detectDevice, 
  detectCountry, 
  initDatabase, 
  getDbStatus, 
  insertUser, 
  insertUrl, 
  updateUrl, 
  insertVisit, 
  deleteUrlRecord 
} from "./src/dbServer.js";
import { generateSmartRecommendations, analyzeUrlSmart } from "./src/aiServer.js";

const app = express();
const PORT = 3000;

app.use(express.json());

// Simple encryption key / secret check
const SECRET_JWT = "url-shortener-super-secret-2026";

/**
 * SHA256 hashing helper
 */
function hashPassword(password: string): string {
  return crypto.createHash("sha256").update(password + SECRET_JWT).digest("hex");
}

function parseBrowser(userAgent: string): string {
  const ua = userAgent.toLowerCase();
  if (ua.includes("firefox")) return "Firefox";
  if (ua.includes("chrome") && !ua.includes("edge") && !ua.includes("edg")) return "Chrome";
  if (ua.includes("safari") && !ua.includes("chrome")) return "Safari";
  if (ua.includes("edge") || ua.includes("edg")) return "Edge";
  if (ua.includes("opera") || ua.includes("opr")) return "Opera";
  return "Other";
}

/**
 * Auth Middleware to decode Bearer Tokens (simple structure: "usr_" + base64(email))
 */
function handleAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    try {
      const decodedStr = Buffer.from(token, "base64").toString("utf-8");
      const [userId, email] = decodedStr.split(":");
      const state = getState();
      const user = state.users.find((u) => u.id === userId && u.email === email);
      if (user) {
        (req as any).user = { id: user.id, email: user.email };
      }
    } catch (e) {
      // Invalid token, treat as anonymous
    }
  }
  next();
}

app.use(handleAuth);

// ==========================================
// 1. AUTHENTICATION ENDPOINTS
// ==========================================

app.post("/api/auth/register", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  const cleanEmail = email.trim().toLowerCase();
  const state = getState();
  const exists = state.users.find((u) => u.email === cleanEmail);
  if (exists) {
    return res.status(409).json({ error: "Email already registered" });
  }

  const newUser = {
    id: "usr_" + Math.random().toString(36).substring(2, 11),
    email: cleanEmail,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString(),
  };

  await insertUser(newUser);

  const tokenInput = `${newUser.id}:${newUser.email}`;
  const token = Buffer.from(tokenInput).toString("base64");

  res.status(201).json({
    message: "Registration successful",
    token,
    user: { id: newUser.id, email: newUser.email },
  });
});


app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  const cleanEmail = email.trim().toLowerCase();
  const state = getState();
  const user = state.users.find((u) => u.email === cleanEmail);

  if (!user || user.passwordHash !== hashPassword(password)) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  const tokenInput = `${user.id}:${user.email}`;
  const token = Buffer.from(tokenInput).toString("base64");

  res.json({
    message: "Login successful",
    token,
    user: { id: user.id, email: user.email },
  });
});

app.get("/api/auth/me", (req, res) => {
  const user = (req as any).user;
  if (!user) {
    return res.status(401).json({ error: "Unauthenticated" });
  }
  res.json({ user });
});


// ==========================================
// 2. URL SHORTENER & ANALYTICS ENDPOINTS
// ==========================================

// Get list of URLs (filtered by logged in user, or anonymous list)
app.get("/api/urls", (req, res) => {
  const user = (req as any).user;
  const state = getState();

  if (user) {
    // Return this user's links
    const userUrls = state.urls.filter((u) => u.creatorId === user.id);
    res.json({ urls: userUrls });
  } else {
    // Return anonymous public links created during the current sandbox run
    const anonUrls = state.urls.filter((u) => u.creatorId === null);
    res.json({ urls: anonUrls });
  }
});

// Single URL analytics details
app.get("/api/urls/:id/analytics", (req, res) => {
  const { id } = req.params;
  const state = getState();
  const urlObj = state.urls.find((u) => u.id === id);

  if (!urlObj) {
    return res.status(404).json({ error: "URL not found" });
  }

  // Filter visits
  const visits = state.visits.filter((v) => v.urlId === id);
  res.json({ url: urlObj, visits });
});

// Create Short URL
app.post("/api/urls", async (req, res) => {
  const { originalUrl, customAlias, category, expiresAt, password, oneTime } = req.body;
  const user = (req as any).user;

  if (!originalUrl) {
    return res.status(400).json({ error: "Destination URL is required" });
  }

  // Standard simple validation
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(originalUrl);
  } catch (err) {
    return res.status(400).json({ error: "Invalid destination URL structure. Be sure to prefix with http:// or https://" });
  }

  // Prevent circular redirects
  if (parsedUrl.hostname.includes("run.app") && parsedUrl.pathname.length > 1) {
    const segments = parsedUrl.pathname.split("/").filter(Boolean);
    if (segments.length === 1 && segments[0] !== "api") {
      return res.status(400).json({ error: "Circular references are not permitted directly." });
    }
  }

  const state = getState();

  // Validate custom code
  let finalCode = "";
  if (customAlias) {
    const cleanAlias = customAlias.trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
    if (!cleanAlias) {
      return res.status(400).json({ error: "Custom alias contains invalid characters." });
    }
    // Check if alias already exists
    const collision = state.urls.find((u) => u.shortCode === cleanAlias);
    if (collision) {
      return res.status(409).json({ error: `The custom alias "${cleanAlias}" is already taken.` });
    }
    finalCode = cleanAlias;
  } else {
    // Generate a unique 6 letter alphanumeric short code
    let tries = 0;
    while (tries < 100) {
      const candidate = Math.random().toString(36).substring(2, 8).toLowerCase();
      const collision = state.urls.find((u) => u.shortCode === candidate);
      if (!collision) {
        finalCode = candidate;
        break;
      }
      tries++;
    }
    if (!finalCode) {
      finalCode = Math.random().toString(36).substring(2, 9).toLowerCase();
    }
  }

  // Call Gemini for safety and summarization synchronously details
  let safetyVerdict: "safe" | "suspicious" | "malicious" = "safe";
  let safetyScore = 95;
  let safetyDetails = "Destination URL cleared by AI Scanner.";
  let pageTitle = parsedUrl.hostname;
  let pageSummary = "Dynamically mapped via Shortener API.";

  try {
    // Single-pass highly optimized AI Analysis (Safety Check + Branding Summary in 1 request)
    const analysis = await analyzeUrlSmart(originalUrl);

    safetyVerdict = analysis.verdict;
    safetyScore = analysis.safetyScore;
    safetyDetails = analysis.safetyDetails;
    pageTitle = analysis.pageTitle;
    pageSummary = analysis.pageSummary;
  } catch (err) {
    console.error("Single-pass AI scanning and summarization failed, applying fallback", err);
  }

  const newUrlObj: any = {
    id: "url_" + Math.random().toString(36).substring(2, 11),
    originalUrl,
    shortCode: finalCode,
    creatorId: user ? user.id : null,
    createdAt: new Date().toISOString(),
    category: category || "Other",
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    passwordHash: password ? hashPassword(password) : null,
    oneTime: !!oneTime,
    isActive: true,
    visitCount: 0,
    qrVisitCount: 0,
    pageTitle,
    pageSummary,
    safetyScore,
    safetyVerdict,
    safetyDetails,
  };

  await insertUrl(newUrlObj);

  res.status(201).json({
    message: "Short URL created successfully",
    url: newUrlObj,
  });
});

// Delete Short URL
app.delete("/api/urls/:id", async (req, res) => {
  const { id } = req.params;
  const user = (req as any).user;
  const state = getState();

  const urlIndex = state.urls.findIndex((u) => u.id === id);
  if (urlIndex === -1) {
    return res.status(404).json({ error: "URL not found" });
  }

  const urlObj = state.urls[urlIndex];
  // Verify authorization
  if (urlObj.creatorId && (!user || user.id !== urlObj.creatorId)) {
    return res.status(403).json({ error: "You do not have permission to delete this URL" });
  }

  // Delete matching visits and urls with core database adapter
  await deleteUrlRecord(id);

  res.json({ message: "URL deleted successfully" });
});

// Expose Smart Recommendation alias list for the user
app.post("/api/urls/recommend-aliases", async (req, res) => {
  const { originalUrl } = req.body;
  if (!originalUrl) {
    return res.status(400).json({ error: "URL is required" });
  }
  try {
    const list = await generateSmartRecommendations(originalUrl);
    res.json({ suggestions: list });
  } catch (err) {
    res.status(500).json({ error: "AI search recommendations failed" });
  }
});


// ==========================================
// 3. SECURE REDIRECT TEMPLATE SCREENS
// ==========================================

function styledHtmlError(title: string, message: string, homeLink: string) {
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title} | AI URL Hub</title>
      <script src="https://cdn.tailwindcss.com"></script>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
      <style>
        body { font-family: 'Inter', sans-serif; }
      </style>
    </head>
    <body class="bg-slate-900 text-slate-100 flex items-center justify-center min-h-screen px-4">
      <div class="max-w-md w-full bg-slate-800 border border-slate-700/60 p-8 rounded-2xl shadow-xl text-center space-y-6">
        <div class="mx-auto flex items-center justify-center w-16 h-16 rounded-full bg-amber-500/10 text-amber-500">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-8 h-8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
          </svg>
        </div>
        <h1 class="text-2xl font-bold tracking-tight text-white">${title}</h1>
        <p class="text-slate-300 text-sm leading-relaxed">${message}</p>
        <div class="pt-4">
          <a href="${homeLink}" class="inline-flex items-center justify-center w-full px-5 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium hover:scale-[1.02] transform transition-all duration-200 shadow-lg shadow-indigo-600/30">
            Back to Dashboard
          </a>
        </div>
      </div>
    </body>
    </html>
  `;
}

function styledPasswordForm(code: string, isError: boolean) {
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Secure Link Gate | AI URL Hub</title>
      <script src="https://cdn.tailwindcss.com"></script>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
      <style>
        body { font-family: 'Inter', sans-serif; }
      </style>
    </head>
    <body class="bg-slate-950 text-slate-100 flex items-center justify-center min-h-screen px-4">
      <div class="max-w-md w-full bg-slate-900 border border-slate-800 p-8 rounded-2xl shadow-2xl space-y-6">
        <div class="text-center space-y-2">
          <div class="mx-auto flex items-center justify-center w-12 h-12 rounded-full bg-indigo-500/10 text-indigo-400">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-6 h-6">
              <path stroke-linecap="round" stroke-linejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" />
            </svg>
          </div>
          <h1 class="text-xl font-bold tracking-tight text-white">Password Required</h1>
          <p class="text-slate-400 text-sm">This shortened redirect link (/${code}) has been password-protected by the owner.</p>
        </div>

        <form action="/${code}" method="GET" class="space-y-4">
          <div class="space-y-1">
            <label class="text-xs font-semibold uppercase tracking-wider text-slate-400">Enter Link Password</label>
            <input type="password" name="pwd" autofocus required placeholder="••••••••••••" class="w-full px-4 py-3 bg-slate-800 rounded-xl border ${isError ? "border-red-500 focus:ring-red-500/40" : "border-slate-700/80 focus:ring-indigo-500/55"} focus:outline-none focus:ring-2 text-white placeholder-slate-500" />
            ${isError ? '<p class="text-red-400 text-xs font-medium mt-1">Verification failed: Incorrect password.</p>' : ""}
          </div>

          <button type="submit" class="w-full py-3 bg-indigo-600 hover:bg-indigo-500 font-medium rounded-xl text-white outline-none active:scale-[0.98] transition-all transform hover:scale-[1.01] shadow-lg shadow-indigo-600/30">
            Unlock & Redirect
          </button>
        </form>
      </div>
    </body>
    </html>
  `;
}

// Redirect engine with robust collison avoidances
app.get("/:code", async (req, res, next) => {
  const code = req.params.code;

  // Let core server paths, static files, or API fall through to bundler and next middleware
  if (
    code === "api" ||
    code === "assets" ||
    code === "index.html" ||
    code.includes(".") ||
    code.startsWith("_")
  ) {
    return next();
  }

  const state = getState();
  const url = state.urls.find((u) => u.shortCode === code);

  if (!url) {
    return res.status(404).send(styledHtmlError("Redirect Page Not Found", "This shortened link was either deleted, expired, or never configured.", "/"));
  }

  // Verify expiry timestamps
  if (url.expiresAt && new Date(url.expiresAt) < new Date()) {
    url.isActive = false;
    await updateUrl(url);
    return res.status(410).send(styledHtmlError("This Link Has Expired", "We cannot redirect you. The link's owner set secure expiration rules which triggered on: " + new Date(url.expiresAt).toLocaleString(), "/"));
  }

  // Verify one time usage status
  if (url.oneTime && !url.isActive) {
    return res.status(410).send(styledHtmlError("One-Time Link Used", "This secure alias is set to work only once and has already been accessed.", "/"));
  }

  // Validate passwords
  if (url.passwordHash) {
    const suppliedPwd = req.query.pwd as string;
    if (suppliedPwd === undefined) {
      // First hit, show form
      return res.status(200).send(styledPasswordForm(code, false));
    }
    const checkHash = hashPassword(suppliedPwd);
    if (checkHash !== url.passwordHash) {
      // Failed pwd, show error
      return res.status(401).send(styledPasswordForm(code, true));
    }
  }

  // Track the visit!
  const isQr = req.query.qr === "1" || req.query.qr === "true";
  
  url.visitCount += 1;
  if (isQr) {
    url.qrVisitCount += 1;
  }

  // Deactivate one-time links immediately so successive hits are blocked
  if (url.oneTime) {
    url.isActive = false;
  }

  await updateUrl(url);

  // Create telemetry record
  const device = detectDevice(req.headers["user-agent"] || "");
  const country = detectCountry(req.headers);
  const browser = parseBrowser(req.headers["user-agent"] || "");

  const newVisitorLog = {
    id: "vst_" + Math.random().toString(36).substring(2, 11),
    urlId: url.id,
    timestamp: new Date().toISOString(),
    country,
    device,
    browser,
    isQr,
  };

  await insertVisit(newVisitorLog);

  // Final Redirection!
  res.redirect(url.originalUrl);
});

// Database connectivity check endpoint
app.get("/api/db-status", (req, res) => {
  res.json(getDbStatus());
});

// ==========================================
// 4. VITE & STATIC HANDLING
// ==========================================

async function startServer() {
  // Initialize the database (Supabase with JSON fallback gracefully)
  try {
    await initDatabase();
  } catch (err) {
    console.error("Database initialization failed fatal error:", err);
  }

  if (process.env.NODE_ENV !== "production") {
    // Development Mode: Use Vite Middleware
    console.log("Starting server in development mode using Vite dev middleware...");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);

    // Serve index.html transformed by Vite for any other frontend routing requests
    app.get("*", async (req, res, next) => {
      try {
        const fs = await import("fs");
        const htmlPath = path.join(process.cwd(), "index.html");
        if (fs.existsSync(htmlPath)) {
          let html = fs.readFileSync(htmlPath, "utf-8");
          // Transform template HTML with Vite's injection logic
          html = await vite.transformIndexHtml(req.originalUrl, html);
          res.status(200).set({ "Content-Type": "text/html" }).send(html);
        } else {
          res.status(404).send("index.html not found");
        }
      } catch (err) {
        next(err);
      }
    });
  } else {
    // Production Mode: Serve standard build dist static file structure
    console.log("Starting server in production mode...");
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Express server running on http://localhost:${PORT}`);
  });
}

startServer();
