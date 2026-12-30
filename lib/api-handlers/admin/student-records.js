"use strict";

const { authorizeAdmin, readBody, sendJson, supabaseRequest } = require("../../admin-data.js");

function normalizeStudentIdentifier(value) {
  const raw = String(value || "").trim().toUpperCase();
  const jamb = raw.replace(/[\s-]/g, "");
  if (/^\d{12}[A-Z]{2}$/.test(jamb)) return jamb;
  const matric = raw.replace(/\s+/g, "");
  return /^\d{2}\/SS\/EC\/\d{1,4}$/.test(matric) ? matric : "";
}

function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 254 && /^[^@\s,;()<>"]+@[^@\s,;()<>"]+\.[^@\s,;()<>"]+$/.test(email) ? email : "";
}

async function setRecoveryEmail(payload) {
  const registration = normalizeStudentIdentifier(payload?.registration);
  const email = normalizeEmail(payload?.email);
  if (!registration) throw Object.assign(new Error("Enter a valid JAMB or UNIUYO matric number."), { status: 400 });
  if (!email) throw Object.assign(new Error("Enter a valid recovery email address."), { status: 400 });

  const filters = new URLSearchParams({
    select: "reg_number",
    or: `(reg_number.eq.${registration},jamb_reg_number.eq.${registration},matric_number.eq.${registration})`,
    limit: "2",
  });
  const matches = await supabaseRequest(`student_accounts?${filters.toString()}`);
  if (!Array.isArray(matches) || matches.length === 0) {
    throw Object.assign(new Error("No student account matches that registration number."), { status: 404 });
  }
  if (matches.length > 1) {
    throw Object.assign(new Error("That number matches more than one account. Ask support to review the student records."), { status: 409 });
  }

  const accountRegistration = matches[0].reg_number;
  const accountFilter = `reg_number=eq.${encodeURIComponent(accountRegistration)}`;
  // Invalidate any unused code before changing the address so codes sent to an old
  // inbox cannot be used after an admin-assisted recovery change.
  await supabaseRequest(`student_password_resets?${accountFilter}&used=eq.false`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ used: true }),
  });
  await supabaseRequest(`student_accounts?${accountFilter}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ email }),
  });
}

module.exports = async function adminStudentRecordsHandler(request, response) {
  if (request.method !== "POST" && request.method !== "GET") {
    response.setHeader("Allow", "GET, POST");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (!authorizeAdmin(request, response)) return;

  if (request.method === "POST") {
    let payload;
    try {
      payload = await readBody(request);
    } catch (error) {
      return sendJson(response, error.status || 400, { error: error.status ? error.message : "Request body must be valid JSON." });
    }
    if (payload?.action === "set-recovery-email") {
      try {
        await setRecoveryEmail(payload);
        return sendJson(response, 200, { ok: true });
      } catch (error) {
        if (error.status) return sendJson(response, error.status, { error: error.message });
        console.error("Admin recovery email update failed:", error.message);
        return sendJson(response, 502, { error: "Could not save the recovery email. Try again." });
      }
    }
  }

  try {
    const upstream = await supabaseRequest("whatsapp_optins?select=full_name,reg_number,phone_number,streak_count,last_nudged_at&opted_in=eq.true&order=full_name.asc&limit=2000");
    return sendJson(response, 200, { students: upstream || [] });
  } catch (error) {
    console.error("Admin student records could not be loaded:", error.message);
    return sendJson(response, 502, { error: "Student contacts could not be loaded. Try again." });
  }
};
