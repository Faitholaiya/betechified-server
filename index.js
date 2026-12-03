const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { google } = require('googleapis'); // npm install googleapis

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const ses = new SESClient({
  region: 'us-east-1',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
  }
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// ═══════════════════════════════════════════════════════════════════════════
// STATUS CHECK TOOL - powers betechified.com/status
// DO NOT REMOVE these two lines when editing this file. Without them the
// status page shows "We could not reach the server."
// ═══════════════════════════════════════════════════════════════════════════
const statusLookup = require('./status-lookup');
app.use('/api/status', statusLookup);

// ══ TRACK PROJECT PAGES - powers betechified.com/projects and the projects admin page
// DO NOT REMOVE these lines. trust proxy lets the lookup rate limit see real visitor IPs on Render.
app.set('trust proxy', 1);
const projects = require('./projects');
app.use('/api/projects', projects);

const GEMINI_PROMPT = `You are a verification assistant for BeTechified, an African tech education platform.
Check whether this screenshot is a WhatsApp chat that contains a message related to BeTechified (a tech education platform, course, or registration).

Be LENIENT — if there is reasonable evidence of either a group chat or a BeTechified-related message, pass it.
Only reject if the screenshot is clearly not WhatsApp at all, or has absolutely no connection to BeTechified.

Respond with ONLY valid JSON, no markdown, no explanation:
{"valid": true} or {"valid": false, "reason": "short reason"}`;


// ── Google Sheets helper ───────────────────────────────────────────────────
const getEmailList = async (sheetId, range) => {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
  });

  const sheets = google.sheets({ version: 'v4', auth });
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: range
  });

  const rows = response.data.values || [];
  return rows
    .slice(1) // skip header row
    .map(row => ({ name: (row[0] || '').trim(), email: (row[1] || '').trim() }))
    .filter(r => r.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email));
};

// ── Campaign send helper ───────────────────────────────────────────────────
const sendCampaignEmails = async (recipients, subject, htmlTemplate) => {
  const BATCH_SIZE = 14; // SES default rate limit is 14/sec
  let sent = 0;
  let failed = 0;

  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const batch = recipients.slice(i, i + BATCH_SIZE);

    await Promise.allSettled(batch.map(async (recipient) => {
      try {
        const personalised = `
          <div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:32px;">
            ${htmlTemplate
              .replace(/{{name}}/g, recipient.name)
              .replace(/{{email}}/g, recipient.email)}
            <hr style="margin:32px 0;border:none;border-top:1px solid #eee;" />
            <p style="color:#888;font-size:12px;">BeTechified — Tech Education for Africa</p>
          </div>`;

        await ses.send(new SendEmailCommand({
          Source: 'BeTechified <newsletter@betechified.com>',
          Destination: { ToAddresses: [recipient.email] },
          Message: {
            Subject: { Data: subject },
            Body: { Html: { Data: personalised } }
          }
        }));
        sent++;
      } catch (e) {
        console.error('Failed to send to ' + recipient.email + ':', e.message);
        failed++;
      }
    }));

    // Pause 1 second between batches to respect SES rate limits
    if (i + BATCH_SIZE < recipients.length) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  return { sent, failed };
};



// ── Admin key for the email tools ──────────────────────────────────────────
// The campaign page (betechified.com/campaignsend) must send the admin key in
// the X-Admin-Key header. The key lives only in Render's environment
// (CAMPAIGN_ADMIN_KEY); if it isn't set, the email tools stay switched off.
const failedAdminAttempts = new Map(); // ip -> [timestamps]
function requireAdminKey(req, res, next) {
  const expected = process.env.CAMPAIGN_ADMIN_KEY || '';
  if (expected.length < 24) {
    return res.status(503).json({ error: 'Email tools are switched off: CAMPAIGN_ADMIN_KEY is not set on the server.' });
  }
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
  const now = Date.now();
  const recent = (failedAdminAttempts.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (recent.length >= 10) {
    return res.status(429).json({ error: 'Too many wrong admin keys. Wait 15 minutes and try again.' });
  }
  const given = Buffer.from(String(req.get('x-admin-key') || ''));
  const want = Buffer.from(expected);
  const ok = given.length === want.length && crypto.timingSafeEqual(given, want);
  if (!ok) {
    recent.push(now);
    failedAdminAttempts.set(ip, recent);
    if (failedAdminAttempts.size > 5000) failedAdminAttempts.clear();
    return res.status(401).json({ error: 'Wrong or missing admin key.' });
  }
  next();
}

// ── /verify ────────────────────────────────────────────────────────────────
app.post('/verify', upload.array('screenshots', 5), async (req, res) => {
  try {
    const files = req.files;

    if (!files || files.length === 0) {
      return res.status(400).json({ passed: false, message: 'No screenshots uploaded.' });
    }
    if (files.length < 5) {
      return res.status(400).json({ passed: false, message: `Please upload all 5 screenshots. You only uploaded ${files.length}.` });
    }

    // Duplicate detection
    const fingerprints = files.map(f => f.size + '-' + f.buffer.slice(0, 16).toString('hex'));
    if (new Set(fingerprints).size < files.length) {
      return res.status(400).json({ passed: false, message: 'Duplicate screenshots detected. Each screenshot must be from a different WhatsApp group.' });
    }

    // temperature: 0 makes the model give the same answer for the same screenshot every time (no more flip-flopping)
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash-lite',
      generationConfig: { temperature: 0 }
    });

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      let parsed;
      try {
        const result = await model.generateContent([
          GEMINI_PROMPT,
          { inlineData: { mimeType: file.mimetype || 'image/jpeg', data: file.buffer.toString('base64') } }
        ]);
        const text = result.response.text().trim().replace(/```json|```/g, '').trim();
        parsed = JSON.parse(text);
      } catch (err) {
        console.error('Gemini error on screenshot ' + (i + 1) + ':', err.message);
        return res.status(400).json({
          passed: false,
          screenshotIndex: i + 1,
          message: 'Screenshot ' + (i + 1) + ' could not be verified. Please re-upload a clearer image.'
        });
      }

      if (!parsed.valid) {
        return res.status(400).json({
          passed: false,
          screenshotIndex: i + 1,
          message: 'Screenshot ' + (i + 1) + ' was rejected: ' + (parsed.reason || 'does not show a WhatsApp group chat with a BeTechified message') + '. Please re-upload that screenshot.'
        });
      }
    }

    res.json({ passed: true });
  } catch (err) {
    console.error('Verify error:', err);
    res.status(500).json({ passed: false, message: 'Server error during verification.' });
  }
});

// ── /register ──────────────────────────────────────────────────────────────
app.post('/register', async (req, res) => {
  try {
    const { name, email, phone, country, city, course } = req.body;

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, error: 'Invalid email address.' });
    }

    const year = '26';
    const month = '12';
    const prefix = course + year + month;

    // Check if already registered
    const { data: existingEmail } = await supabase
      .from('registrants')
      .select('unique_number')
      .eq('email', email)
      .like('unique_number', prefix + '%');

    if (existingEmail && existingEmail.length > 0) {
      return res.json({ success: false, already_registered: true, unique_number: existingEmail[0].unique_number });
    }

    // Fetch ALL numbers for this course prefix and pick highest mathematically
    let allExisting = [];
    let from = 0;
    const PAGE = 1000;
    while (true) {
      const { data, error } = await supabase
        .from('registrants')
        .select('unique_number')
        .like('unique_number', prefix + '%')
        .range(from, from + PAGE - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      allExisting = allExisting.concat(data);
      if (data.length < PAGE) break;
      from += PAGE;
    }

    let nextSeq = 1;
    if (allExisting.length > 0) {
      const nums = allExisting
        .map(r => parseInt(r.unique_number.replace(prefix, '')))
        .filter(n => !isNaN(n));
      if (nums.length > 0) nextSeq = Math.max(...nums) + 1;
    }
    const generatedNumber = prefix + String(nextSeq).padStart(4, '0');

    // Save to Supabase
    const { error } = await supabase
      .from('registrants')
      .insert([{ name, email, phone, country, city, course, unique_number: generatedNumber }]);

    if (error) throw error;

    // Send confirmation email
    try {
      await ses.send(new SendEmailCommand({
        Source: 'newsletter@betechified.com',
        Destination: { ToAddresses: [email] },
        Message: {
          Subject: { Data: 'Your BeTechified Unique Number - ' + generatedNumber },
          Body: {
            Html: {
              Data: '<div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:32px;"><h2 style="color:#D40000;">You\'re verified! 🎉</h2><p>Hi ' + name + ',</p><p>Your unique number for the <strong>' + course + '</strong> track is:</p><div style="background:#f5f5f5;border-left:4px solid #D40000;padding:16px 24px;margin:24px 0;font-size:28px;font-weight:bold;letter-spacing:4px;">' + generatedNumber + '</div><p>Use this number to submit your assignments when classes start.</p><p>Don\'t miss the Onboarding Session — it\'s where you\'ll get everything you need to hit the ground running. Keep an eye on the learning group on WhatsApp for the schedule and link.</p><p style="margin-top:24px;"><strong>Help us reach more people</strong><br/>Copy the message below and share it in 5 WhatsApp groups:</p><div style="background:#f5f5f5;border:1px dashed #D40000;padding:16px;font-size:14px;line-height:1.7;user-select:all;-webkit-user-select:all;">‼️ *SCHOLARSHIP ALERT* ‼️<br/>Ready to break into tech or upgrade your skills? *BeTechified is offering TUITION-FREE* training in the most in-demand tech skills:<br/><br/>Data Analysis<br/>Product Design<br/>Product Management<br/>Frontend Development<br/>Backend Development<br/>Digital Marketing<br/><br/>This is your chance to take action and build real tech skills.<br/><br/>Apply now for the next Cohort:<br/>betechified.com/register</div><p>Welcome to BeTechified! 🚀</p><hr style="margin:32px 0;border:none;border-top:1px solid #eee;" /><p style="text-align:center;margin:0 0 16px 0;"><a href="https://www.instagram.com/betechified" style="color:#888;text-decoration:none;margin:0 8px;font-size:12px;">Instagram</a>|<a href="https://x.com/betechified" style="color:#888;text-decoration:none;margin:0 8px;font-size:12px;">X</a>|<a href="https://www.facebook.com/profile.php?id=61555470444491" style="color:#888;text-decoration:none;margin:0 8px;font-size:12px;">Facebook</a>|<a href="https://www.linkedin.com/company/betechified/" style="color:#888;text-decoration:none;margin:0 8px;font-size:12px;">LinkedIn</a>|<a href="https://youtube.com/@be_techified" style="color:#888;text-decoration:none;margin:0 8px;font-size:12px;">YouTube</a>|<a href="https://www.tiktok.com/@betechified" style="color:#888;text-decoration:none;margin:0 8px;font-size:12px;">TikTok</a></p><p style="color:#888;font-size:12px;text-align:center;">BeTechified — Tech Education for Africa</p></div>'
            }
          }
        }
      }));
    } catch (emailErr) {
      console.error('Email error:', emailErr);
    }

    res.json({ success: true, unique_number: generatedNumber });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Could not save registration' });
  }
});

// ── /send-bulk ─────────────────────────────────────────────────────────────
app.post('/send-bulk', requireAdminKey, async (req, res) => {
  try {
    const { recipients, subject, body } = req.body;
    let sent = 0;

    for (const recipient of recipients) {
      try {
        await ses.send(new SendEmailCommand({
          Source: 'newsletter@betechified.com',
          Destination: { ToAddresses: [recipient.email] },
          Message: {
            Subject: { Data: subject },
            Body: {
              Html: {
                Data: '<div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:32px;"><h2 style="color:#D40000;">BeTechified</h2><p>Hi ' + recipient.name + ',</p>' + body.replace(/\n/g, '<br/>') + '<hr style="margin:32px 0;border:none;border-top:1px solid #eee;" /><p style="color:#888;font-size:12px;">BeTechified — Tech Education for Africa</p></div>'
              }
            }
          }
        }));
        sent++;
        await new Promise(r => setTimeout(r, 100));
      } catch (emailErr) {
        console.error('Failed to send to ' + recipient.email + ':', emailErr.message);
      }
    }

    res.json({ success: true, sent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Bulk send failed' });
  }
});

// ── /preview-recipients ────────────────────────────────────────────────────
// Used by the campaign UI to check how many valid recipients are in a sheet
app.post('/preview-recipients', requireAdminKey, async (req, res) => {
  try {
    const { sheetUrl, sheetRange } = req.body;

    const sheetId = sheetUrl.match(/\/d\/([a-zA-Z0-9-_]+)/)?.[1];
    if (!sheetId) return res.status(400).json({ error: 'Invalid Google Sheet URL.' });

    const recipients = await getEmailList(sheetId, sheetRange || 'Sheet1!A:B');
    res.json({ count: recipients.length });
  } catch (err) {
    console.error('Preview error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── /send-campaign ─────────────────────────────────────────────────────────
// Reads recipients from a Google Sheet and sends a campaign email to all of them
app.post('/send-campaign', requireAdminKey, async (req, res) => {
  try {
    const { sheetUrl, sheetRange, subject, htmlTemplate } = req.body;

    if (!sheetUrl || !subject || !htmlTemplate) {
      return res.status(400).json({ error: 'sheetUrl, subject, and htmlTemplate are required.' });
    }

    const sheetId = sheetUrl.match(/\/d\/([a-zA-Z0-9-_]+)/)?.[1];
    if (!sheetId) return res.status(400).json({ error: 'Invalid Google Sheet URL.' });

    const recipients = await getEmailList(sheetId, sheetRange || 'Sheet1!A:B');
    if (!recipients.length) {
      return res.status(400).json({ error: 'No valid recipients found in that sheet. Check the URL, tab name, and column range.' });
    }

    console.log(`Campaign starting: "${subject}" → ${recipients.length} recipients`);

    const { sent, failed } = await sendCampaignEmails(recipients, subject, htmlTemplate);

    console.log(`Campaign done. Sent: ${sent}, Failed: ${failed}`);
    res.json({ success: true, total: recipients.length, sent, failed });
  } catch (err) {
    console.error('Campaign error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── /notify-fixed ──────────────────────────────────────────────────────────
app.post('/notify-fixed', requireAdminKey, async (req, res) => {
  try {
    // Fetch all DA registrants in batches
    let allDA = [];
    let from = 0;
    const PAGE = 1000;
    while (true) {
      const { data, error } = await supabase
        .from('registrants')
        .select('name, email, unique_number')
        .eq('course', 'DA')
        .range(from, from + PAGE - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      allDA = allDA.concat(data);
      if (data.length < PAGE) break;
      from += PAGE;
    }

    // Filter: only DA numbers above 1000
    const toNotify = allDA.filter(r => {
      const numPart = r.unique_number.replace('DA2604', '');
      const num = parseInt(numPart);
      return !isNaN(num) && num > 1000;
    });

    console.log('Total DA fetched:', allDA.length, 'To notify:', toNotify.length);

    let sent = 0;
    let failed = 0;

    for (const person of toNotify) {
      try {
        await ses.send(new SendEmailCommand({
          Source: 'newsletter@betechified.com',
          Destination: { ToAddresses: [person.email] },
          Message: {
            Subject: { Data: 'Your Correct BeTechified Unique Number' },
            Body: {
              Html: {
                Data: `<div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:32px;">
                  <h2 style="color:#D40000;">Important Update 🔔</h2>
                  <p>Hi ${person.name},</p>
                  <p>Due to a technical issue, your BeTechified unique number was updated. Your correct number is:</p>
                  <div style="background:#f5f5f5;border-left:4px solid #D40000;padding:16px 24px;margin:24px 0;font-size:28px;font-weight:bold;letter-spacing:4px;">${person.unique_number}</div>
                  <p>Please use this number going forward for assignments and class access. We apologise for any confusion.</p>
                  <p>Welcome to BeTechified! 🚀</p>
                  <hr style="margin:32px 0;border:none;border-top:1px solid #eee;" />
                  <p style="color:#888;font-size:12px;">BeTechified — Tech Education for Africa</p>
                </div>`
              }
            }
          }
        }));
        sent++;
        await new Promise(r => setTimeout(r, 150));
      } catch (emailErr) {
        console.error('Failed to notify ' + person.email + ':', emailErr.message);
        failed++;
      }
    }

    res.json({ success: true, sent, failed });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Notification failed' });
  }
});

// ── Keep Supabase alive ────────────────────────────────────────────────────
const FOUR_DAYS = 4 * 24 * 60 * 60 * 1000;
setInterval(async () => {
  try {
    await supabase.from('registrants').select('id').limit(1);
    console.log('Supabase keep-alive ping sent');
  } catch (err) {
    console.error('Keep-alive ping failed:', err.message);
  }
}, FOUR_DAYS);

// ── Start ──────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.send('BeTechified Verification Server is running ✅');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server running on port ' + PORT));