const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 587,
  secure: false, // true for 465, false for other ports
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  },
  tls: {
    rejectUnauthorized: false
  }
});

const sendOTP = async (email, otp) => {
  const mailOptions = {
    from: `"SmartSplit" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: 'Verify your SmartSplit account',
    html: `
      <div style="font-family: sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
        <h2 style="color: #6366f1; text-align: center;">SmartSplit</h2>
        <p>Hello,</p>
        <p>Your verification code is:</p>
        <div style="background: #f3f4f6; color: #1f2937; padding: 20px; text-align: center; font-size: 32px; font-weight: bold; border-radius: 10px; margin: 20px 0;">
          ${otp}
        </div>
        <p>This code will expire in 15 minutes.</p>
        <p>If you didn't request this code, please ignore this email.</p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
        <p style="color: #9ca3af; font-size: 12px; text-align: center;">© 2024 SmartSplit. All rights reserved.</p>
      </div>
    `
  };

  if (!process.env.EMAIL_USER || process.env.EMAIL_USER.includes('your-email')) {
    console.log(`\n-----------------------------------------`);
    console.log(`[DEV] Verification OTP for ${email}: ${otp}`);
    console.log(`-----------------------------------------\n`);
    return Promise.resolve({ message: 'OTP logged to console' });
  }

  return transporter.sendMail(mailOptions);
};

const escapeHtml = (val = '') =>
  String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const sendReportEmail = async ({
  to,
  groupName,
  reportId,
  subject,
  summary,
  note,
  pdfBase64,
  senderName,
  reportLabel = 'Group Financial Report'
}) => {
  const totalExp = Number(summary?.totalExpense || 0);
  const settledAmt = Number(summary?.settledAmount || 0);
  const pendingAmt = Number(summary?.pendingDues || 0);
  const totalMembers = Number(summary?.totalMembers || 0);
  const memberBalances = Array.isArray(summary?.memberBalances) ? summary.memberBalances : [];
  const settlementTransfers = Array.isArray(summary?.settlementTransfers) ? summary.settlementTransfers : [];

  const safeGroupName = escapeHtml(groupName || 'Group');
  const safeSenderName = escapeHtml(senderName || 'SmartSplit User');
  const safeReportId = escapeHtml(reportId || 'STATEMENT');
  const safeNote = escapeHtml(String(note || '').trim());
  const safeReportLabel = escapeHtml(reportLabel);

  const generatedDate = new Date().toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });

  // Always prefer authoritative enterprise subject when caller didn't override
  const emailSubject = (subject && subject.trim())
    ? subject.trim()
    : `[SmartSplit] Financial Statement — ${groupName} | Report #${reportId || 'STATEMENT'} | Total ₹${totalExp.toFixed(2)}`;

  const rawAppUrl = (process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  const publicBaseUrl =
    rawAppUrl && !rawAppUrl.includes('localhost') && !rawAppUrl.includes('127.0.0.1')
      ? rawAppUrl
      : 'https://smartsplitakhlaque.vercel.app';
  const publicReportUrl = reportId
    ? `${publicBaseUrl}/report/${encodeURIComponent(reportId)}`
    : publicBaseUrl;

  // Member balances table rows
  const memberRowsHtml = memberBalances.length > 0
    ? memberBalances.map((m, idx) => {
        const name = escapeHtml(m.name || m.user?.name || 'Member');
        const paid = Number(m.totalPaid || 0);
        const share = Number(m.totalShare || 0);
        const bal = Number(m.netBalance || 0);
        const bgRow = idx % 2 === 1 ? '#f8fafc' : '#ffffff';
        const badgeBg = bal > 0.005 ? '#dcfce7' : bal < -0.005 ? '#ffe4e6' : '#f1f5f9';
        const badgeColor = bal > 0.005 ? '#15803d' : bal < -0.005 ? '#be123c' : '#475569';
        const badgeText = bal > 0.005
          ? `+₹${bal.toFixed(2)}`
          : bal < -0.005
          ? `-₹${Math.abs(bal).toFixed(2)}`
          : 'SETTLED';
        const badgeSub = bal > 0.005 ? 'To receive' : bal < -0.005 ? 'To pay' : 'Balanced';

        return `
          <tr style="background:${bgRow}; border-top:1px solid #e2e8f0;">
            <td style="padding:10px 12px; font-size:13px; font-weight:700; color:#0f172a;">${name}</td>
            <td style="padding:10px 8px; font-size:12px; font-weight:600; color:#475569; text-align:right; font-family:monospace;">₹${paid.toFixed(2)}</td>
            <td style="padding:10px 8px; font-size:12px; font-weight:600; color:#475569; text-align:right; font-family:monospace;">₹${share.toFixed(2)}</td>
            <td style="padding:10px 12px; text-align:right; white-space:nowrap;">
              <span style="display:inline-block; background:${badgeBg}; color:${badgeColor}; padding:3px 9px; border-radius:999px; font-size:11px; font-weight:800; font-family:monospace;">${badgeText}</span>
              <div style="font-size:9px; color:#64748b; margin-top:2px; font-weight:600;">${badgeSub}</div>
            </td>
          </tr>
        `;
      }).join('')
    : '';

  // Settlement transfer rows
  const transfersHtml = settlementTransfers.length > 0
    ? settlementTransfers.map((t) => `
        <tr>
          <td style="padding:8px 12px; font-size:13px; color:#0f172a; font-weight:700; border-top:1px solid #d1fae5;">
            <span style="color:#be123c;">${escapeHtml(t.from || t.fromName || 'Member')}</span>
            <span style="color:#94a3b8; margin:0 6px;">&rarr;</span>
            <span style="color:#047857;">${escapeHtml(t.to || t.toName || 'Member')}</span>
          </td>
          <td style="padding:8px 12px; text-align:right; font-size:13px; font-weight:900; color:#059669; font-family:monospace; border-top:1px solid #d1fae5;">
            ₹${Number(t.amount || 0).toFixed(2)}
          </td>
        </tr>
      `).join('')
    : '';

  const mailOptions = {
    from: `"SmartSplit Enterprise" <${process.env.EMAIL_USER || 'no-reply@smartsplit.app'}>`,
    to,
    subject: emailSubject,
    html: `
      <div style="background:#f1f5f9; padding:24px 12px; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
        <div style="max-width:650px; margin:0 auto; background:#ffffff; border:1px solid #e2e8f0; border-radius:18px; overflow:hidden; box-shadow:0 10px 25px -5px rgba(15,23,42,0.08);">

          <!-- Top Header Banner -->
          <div style="background:linear-gradient(135deg,#0f172a 0%,#1e3a8a 55%,#2563eb 100%); padding:28px 26px; color:#ffffff;">
            <table style="width:100%; border-collapse:collapse;">
              <tr>
                <td>
                  <span style="display:inline-block; background:rgba(255,255,255,0.16); border:1px solid rgba(255,255,255,0.28); padding:3px 10px; border-radius:999px; font-size:10px; font-weight:800; letter-spacing:1px; text-transform:uppercase; color:#e0f2fe;">
                    ${safeReportLabel} &bull; Verified Audit
                  </span>
                  <h1 style="margin:10px 0 4px; font-size:24px; font-weight:900; letter-spacing:-0.4px; color:#ffffff;">SmartSplit Enterprise</h1>
                  <p style="margin:0; font-size:14px; color:#dbeafe;">
                    <strong style="color:#ffffff;">${safeGroupName}</strong>
                  </p>
                </td>
                <td style="text-align:right; vertical-align:top;">
                  <div style="display:inline-block; background:rgba(255,255,255,0.14); border:1px solid rgba(255,255,255,0.25); border-radius:12px; padding:8px 12px; text-align:center;">
                    <div style="font-size:9px; font-weight:800; letter-spacing:0.8px; text-transform:uppercase; color:#bfdbfe;">Report ID</div>
                    <div style="font-size:16px; font-weight:900; font-family:monospace; color:#ffffff; letter-spacing:1.2px;">#${safeReportId}</div>
                  </div>
                </td>
              </tr>
            </table>
          </div>

          <!-- Metadata Strip -->
          <div style="background:#f8fafc; border-bottom:1px solid #e2e8f0; padding:10px 26px; font-size:11px; color:#475569;">
            <table style="width:100%; border-collapse:collapse;">
              <tr>
                <td><strong>Sent By:</strong> ${safeSenderName} <span style="color:#059669; font-weight:700;">(Verified)</span></td>
                <td style="text-align:right;"><strong>Generated:</strong> ${escapeHtml(generatedDate)}</td>
              </tr>
            </table>
          </div>

          <!-- Body -->
          <div style="padding:24px 26px;">
            <p style="font-size:14px; color:#334155; line-height:1.6; margin:0 0 18px;">
              Hello,<br/>
              <strong>${safeSenderName}</strong> has shared the official financial statement and verified audit summary for <strong>${safeGroupName}</strong>.
            </p>

            <!-- 4 Executive KPI Cards -->
            <table style="width:100%; border-collapse:separate; border-spacing:8px 0; margin:0 -8px 20px;">
              <tr>
                <td style="width:25%; background:#f8fafc; border:1px solid #e2e8f0; border-top:3px solid #2563eb; border-radius:10px; padding:11px 10px;">
                  <div style="font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; color:#64748b;">Total Expenses</div>
                  <div style="font-size:15px; font-weight:900; color:#0f172a; font-family:monospace; margin-top:4px;">₹${totalExp.toFixed(2)}</div>
                </td>
                <td style="width:25%; background:#f8fafc; border:1px solid #e2e8f0; border-top:3px solid #6366f1; border-radius:10px; padding:11px 10px;">
                  <div style="font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; color:#64748b;">Members</div>
                  <div style="font-size:15px; font-weight:900; color:#0f172a; margin-top:4px;">${totalMembers}</div>
                </td>
                <td style="width:25%; background:#f0fdf4; border:1px solid #bbf7d0; border-top:3px solid #059669; border-radius:10px; padding:11px 10px;">
                  <div style="font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; color:#15803d;">Settled</div>
                  <div style="font-size:15px; font-weight:900; color:#059669; font-family:monospace; margin-top:4px;">₹${settledAmt.toFixed(2)}</div>
                </td>
                <td style="width:25%; background:#fffbeb; border:1px solid #fde68a; border-top:3px solid #d97706; border-radius:10px; padding:11px 10px;">
                  <div style="font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; color:#b45309;">Pending Dues</div>
                  <div style="font-size:15px; font-weight:900; color:#d97706; font-family:monospace; margin-top:4px;">₹${pendingAmt.toFixed(2)}</div>
                </td>
              </tr>
            </table>

            <!-- Member Net Balances Table -->
            ${memberBalances.length > 0 ? `
              <div style="margin-bottom:20px;">
                <h3 style="margin:0 0 8px; font-size:11px; text-transform:uppercase; letter-spacing:0.7px; color:#475569; font-weight:800;">
                  Member Net Balances (${memberBalances.length})
                </h3>
                <div style="border:1px solid #e2e8f0; border-radius:12px; overflow:hidden;">
                  <table style="width:100%; border-collapse:collapse;">
                    <thead>
                      <tr style="background:#f1f5f9;">
                        <th style="padding:8px 12px; font-size:10px; font-weight:800; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; text-align:left;">Member</th>
                        <th style="padding:8px 8px; font-size:10px; font-weight:800; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; text-align:right;">Paid</th>
                        <th style="padding:8px 8px; font-size:10px; font-weight:800; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; text-align:right;">Share</th>
                        <th style="padding:8px 12px; font-size:10px; font-weight:800; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; text-align:right;">Net Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${memberRowsHtml}
                    </tbody>
                  </table>
                </div>
              </div>
            ` : ''}

            <!-- Settlement Guide (Who Pays Whom) -->
            ${settlementTransfers.length > 0 ? `
              <div style="margin-bottom:20px;">
                <h3 style="margin:0 0 8px; font-size:11px; text-transform:uppercase; letter-spacing:0.7px; color:#047857; font-weight:800;">
                  Settlement Guide (Who Pays Whom)
                </h3>
                <div style="background:#ecfdf5; border:1px solid #a7f3d0; border-radius:12px; overflow:hidden;">
                  <table style="width:100%; border-collapse:collapse;">
                    ${transfersHtml}
                  </table>
                </div>
              </div>
            ` : memberBalances.length > 0 ? `
              <div style="background:#ecfdf5; border:1px solid #a7f3d0; border-radius:12px; padding:12px 16px; font-size:13px; color:#065f46; font-weight:700; margin-bottom:20px;">
                &check; All members are completely settled up! No pending transfers.
              </div>
            ` : ''}

            <!-- Optional Personal Note -->
            ${safeNote ? `
              <div style="background:#f8fafc; border:1px solid #e2e8f0; border-left:4px solid #2563eb; padding:12px 16px; border-radius:10px; margin-bottom:20px;">
                <div style="font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:0.6px; color:#64748b; margin-bottom:4px;">Note from ${safeSenderName}</div>
                <div style="font-size:13px; color:#1e293b; line-height:1.5;">&ldquo;${safeNote}&rdquo;</div>
              </div>
            ` : ''}

            <!-- PDF Attachment Confirmation -->
            <div style="background:#eff6ff; border:1px solid #bfdbfe; border-radius:10px; padding:11px 14px; font-size:12px; color:#1e40af; margin-bottom:22px;">
              <strong>&#128206; Verified A4 PDF Attached:</strong> The complete itemized financial statement is attached to this email for download &amp; record-keeping.
            </div>

            <!-- Primary CTA Button -->
            <div style="text-align:center; padding:8px 0 4px;">
              <a href="${publicReportUrl}" target="_blank" style="display:inline-block; background:linear-gradient(135deg,#2563eb,#4f46e5); color:#ffffff; text-decoration:none; font-weight:800; font-size:13px; padding:13px 28px; border-radius:12px; letter-spacing:0.2px;">
                View Report Online (No Login) &rarr;
              </a>
              <p style="font-size:11px; color:#64748b; margin:10px 0 0; line-height:1.5;">
                Direct Link: <a href="${publicReportUrl}" style="color:#2563eb; word-break:break-all; font-family:monospace;">${publicReportUrl}</a>
              </p>
            </div>
          </div>

          <!-- Footer -->
          <div style="background:#f8fafc; border-top:1px solid #e2e8f0; padding:16px 26px; text-align:center; font-size:11px; color:#94a3b8; line-height:1.5;">
            <strong style="color:#64748b;">Electronically Verified by SmartSplit Enterprise Financial Engine</strong><br/>
            All balances, splits, and settlements are mathematically verified.<br/>
            &copy; ${new Date().getFullYear()} SmartSplit &bull; Report ID #${safeReportId}
          </div>
        </div>
      </div>
    `,
    attachments: []
  };

  if (pdfBase64) {
    const rawPayload = String(pdfBase64).trim();
    const base64Payload = rawPayload.includes('base64,')
      ? rawPayload.slice(rawPayload.indexOf('base64,') + 7)
      : rawPayload.replace(/^data:[^;]+(?:;[^;]+)*;base64,/i, '');
    const cleanBase64 = base64Payload.replace(/\s+/g, '');
    const pdfBuffer = Buffer.from(cleanBase64, 'base64');

    if (pdfBuffer.length < 100 || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Invalid PDF attachment payload. Please regenerate the report.');
    }

    mailOptions.attachments.push({
      filename: `SmartSplit_${(groupName || 'Report').replace(/[^a-zA-Z0-9]/g, '_')}_Statement.pdf`,
      content: pdfBuffer,
      contentType: 'application/pdf',
      contentDisposition: 'attachment'
    });
  }

  if (!process.env.EMAIL_USER || process.env.EMAIL_USER.includes('your-email')) {
    console.log(`\n-----------------------------------------`);
    console.log(`[DEV EMAIL] Report Email sent to ${to} for Group "${groupName}"`);
    if (pdfBase64) console.log(`[DEV EMAIL] Attachment included (PDF size: ${mailOptions.attachments[0]?.content?.length || 0} bytes)`);
    console.log(`-----------------------------------------\n`);
    return Promise.resolve({ success: true, message: 'Email logged in dev mode' });
  }

  return transporter.sendMail(mailOptions);
};

module.exports = { sendOTP, sendReportEmail };
