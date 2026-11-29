// Admin JS utilities for SR Library Admin Panel

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toggleSidebar() {
  const sidebar = document.getElementById('adminSidebar');
  const overlay = document.getElementById('sidebarOverlay');
  if (sidebar && overlay) {
    sidebar.classList.toggle('active');
    overlay.classList.toggle('active');
  }
}

function closeSidebar() {
  const sidebar = document.getElementById('adminSidebar');
  const overlay = document.getElementById('sidebarOverlay');
  if (sidebar && overlay) {
    sidebar.classList.remove('active');
    overlay.classList.remove('active');
  }
}

function showToast(msg, type = 'success') {
  let tc = document.getElementById('toastContainer');
  if (!tc) {
    tc = document.createElement('div');
    tc.className = 'toast-container';
    tc.id = 'toastContainer';
    document.body.appendChild(tc);
  }
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  const span = document.createElement('span');
  span.textContent = msg;
  toast.appendChild(span);
  tc.appendChild(toast);
  setTimeout(() => {
    toast.style.transition = 'opacity 0.4s, transform 0.4s';
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    setTimeout(() => toast.remove(), 400);
  }, 4200);
}

// ─── Approve / Reject Student ────────────────────────────────────────────────
async function approveStudent(id, name, btn) {
  if (btn) {
    btn.disabled = true;
    btn.dataset.origText = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Approving...';
  }
  try {
    const res = await fetch(`/admin/students/${id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    if (res.status === 401) {
      window.location.href = '/admin/login';
      return;
    }
    const data = await res.json();
    if (data.success) {
      showToast('✅ ' + (data.message || 'Student approved!'), 'success');
      setTimeout(() => location.reload(), 900);
    } else {
      showToast('❌ ' + (data.message || 'Approval failed'), 'danger');
      if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Approve'; }
    }
  } catch (err) {
    showToast('❌ Error: ' + err.message, 'danger');
    if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Approve'; }
  }
}

async function rejectStudent(id, name, btn) {
  if (!window.confirm(`Are you sure you want to reject the application for "${name || 'this student'}"?`)) return;
  if (btn) {
    btn.disabled = true;
    btn.dataset.origText = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Rejecting...';
  }
  try {
    const res = await fetch(`/admin/students/${id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ reason: 'Registration details did not meet requirements' }),
    });
    if (res.status === 401) {
      window.location.href = '/admin/login';
      return;
    }
    const data = await res.json();
    if (data.success) {
      showToast('✅ ' + (data.message || 'Student rejected.'), 'success');
      setTimeout(() => location.reload(), 900);
    } else {
      showToast('❌ ' + (data.message || 'Rejection failed'), 'danger');
      if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Reject'; }
    }
  } catch (err) {
    showToast('❌ Error: ' + err.message, 'danger');
    if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Reject'; }
  }
}

// ─── Delete / Archive Student Confirmation Modal ─────────────────────────────
function confirmDeleteStudent(id, name = 'Student', studentCode = '', isSuperAdmin = false) {
  const existingModal = document.getElementById('deleteConfirmModal');
  if (existingModal) existingModal.remove();

  const expectedCode = String(studentCode || '').trim();
  const safeName = escapeHtml(name);
  const safeCode = escapeHtml(expectedCode || 'N/A');

  const permanentSection = isSuperAdmin && expectedCode
    ? `
      <div style="margin-top:14px;padding:14px;border-radius:10px;border:1px solid #fecaca;background:#fef2f2;">
        <div style="font-size:12.5px;font-weight:700;color:#991b1b;margin-bottom:6px;">
          <i class="fa-solid fa-triangle-exclamation"></i> Permanent Delete (Super Admin Only)
        </div>
        <p style="font-size:12px;color:#7f1d1d;margin:0 0 8px 0;line-height:1.45;">
          Permanently removes the student record, frees their seat, cancels active bookings, and cannot be undone. Type <strong>${safeCode}</strong> below to confirm:
        </p>
        <input type="text" id="permDeleteConfirmInput" class="form-control" placeholder="Type ${safeCode} to enable permanent delete" style="width:100%;padding:8px 10px;font-size:13px;border:1px solid #fca5a5;border-radius:8px;margin-bottom:10px;background:#fff;" />
        <button type="button" id="executePermDeleteBtn" class="btn btn-danger btn-sm" disabled style="width:100%;justify-content:center;background:#dc2626;border-color:#dc2626;">
          <i class="fa-solid fa-trash"></i> Permanently Delete Student
        </button>
      </div>
    `
    : `
      <div style="margin-top:12px;padding:10px 12px;border-radius:8px;background:#f8fafc;border:1px solid #e2e8f0;font-size:12px;color:#64748b;">
        <i class="fa-solid fa-shield-halved"></i> Permanent deletion is restricted to Super Admins. You can safely Archive this student instead.
      </div>
    `;

  const modalHtml = `
    <div id="deleteConfirmModal" style="position:fixed;inset:0;background:rgba(15,23,42,0.65);backdrop-filter:blur(4px);z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#ffffff;border-radius:16px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.25);width:100%;max-width:480px;max-height:90vh;overflow-y:auto;border:1px solid #e2e8f0;">
        <div style="background:#fee2e2;border-bottom:1px solid #fecaca;padding:18px 22px;display:flex;align-items:center;justify-content:space-between;gap:12px;">
          <div style="display:flex;align-items:center;gap:12px;">
            <div style="width:40px;height:40px;border-radius:10px;background:#ef4444;color:#fff;display:flex;align-items:center;justify-content:center;font-size:18px;flex-shrink:0;">
              <i class="fa-solid fa-user-xmark"></i>
            </div>
            <div>
              <h3 style="margin:0;font-size:16.5px;font-weight:700;color:#991b1b;">Remove Student</h3>
              <div style="font-size:12px;color:#b91c1c;">${safeName} (${safeCode})</div>
            </div>
          </div>
          <button type="button" id="closeDeleteModalX" style="background:none;border:none;font-size:20px;color:#991b1b;cursor:pointer;">&times;</button>
        </div>

        <div style="padding:20px 22px;">
          <div style="padding:14px;border-radius:10px;border:1px solid #fed7aa;background:#fff7ed;">
            <div style="font-size:13px;font-weight:700;color:#9a3412;margin-bottom:4px;">
              <i class="fa-solid fa-box-archive"></i> Option 1: Archive Student (Recommended, Restorable)
            </div>
            <p style="font-size:12px;color:#9a3412;margin:0 0 10px 0;line-height:1.45;">
              Hides the student from active lists, frees any occupied seat, and cancels active bookings while preserving all records.
            </p>
            <button type="button" id="executeArchiveBtn" class="btn btn-warning btn-sm" style="width:100%;justify-content:center;font-weight:700;">
              <i class="fa-solid fa-box-archive"></i> Archive Student
            </button>
          </div>

          ${permanentSection}

          <div style="display:flex;justify-content:flex-end;margin-top:16px;">
            <button type="button" id="cancelDeleteBtn" class="btn btn-ghost btn-sm">Cancel</button>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);

  const modalEl = document.getElementById('deleteConfirmModal');
  const closeModal = () => modalEl.remove();

  document.getElementById('cancelDeleteBtn').addEventListener('click', closeModal);
  document.getElementById('closeDeleteModalX').addEventListener('click', closeModal);
  modalEl.addEventListener('click', (e) => { if (e.target === modalEl) closeModal(); });

  const escHandler = (e) => {
    if (e.key === 'Escape') {
      closeModal();
      document.removeEventListener('keydown', escHandler);
    }
  };
  document.addEventListener('keydown', escHandler);

  async function runDelete(mode, confirmVal = '') {
    const res = await fetch(`/admin/students/${id}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ mode, confirmStudentId: confirmVal }),
    });
    if (res.status === 401) {
      window.location.href = '/admin/login';
      return null;
    }
    return res.json();
  }

  const archiveBtn = document.getElementById('executeArchiveBtn');
  archiveBtn.addEventListener('click', async () => {
    archiveBtn.disabled = true;
    archiveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Archiving...';
    try {
      const data = await runDelete('archive');
      if (!data) return;
      closeModal();
      if (data.success) {
        showToast('✅ ' + data.message, 'success');
        setTimeout(() => location.reload(), 700);
      } else {
        showToast('❌ ' + (data.message || 'Archive failed'), 'danger');
      }
    } catch (err) {
      closeModal();
      showToast('❌ Error: ' + err.message, 'danger');
    }
  });

  const confirmInput = document.getElementById('permDeleteConfirmInput');
  const permBtn = document.getElementById('executePermDeleteBtn');
  if (confirmInput && permBtn) {
    confirmInput.addEventListener('input', () => {
      permBtn.disabled = confirmInput.value.trim().toLowerCase() !== expectedCode.toLowerCase();
    });
    permBtn.addEventListener('click', async () => {
      permBtn.disabled = true;
      permBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Deleting...';
      try {
        const data = await runDelete('permanent', confirmInput.value.trim());
        if (!data) return;
        closeModal();
        if (data.success) {
          showToast('✅ ' + data.message, 'success');
          if (document.getElementById(`student-row-${id}`)) {
            setTimeout(() => location.reload(), 700);
          } else {
            setTimeout(() => { window.location.href = '/admin/students'; }, 800);
          }
        } else {
          showToast('❌ ' + (data.message || 'Permanent delete failed'), 'danger');
        }
      } catch (err) {
        closeModal();
        showToast('❌ Error: ' + err.message, 'danger');
      }
    });
  }
}

function deleteStudent(id, name = '') {
  confirmDeleteStudent(id, name);
}

async function restoreStudent(id, name, btn) {
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }
  try {
    const res = await fetch(`/admin/students/${id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    const data = await res.json();
    if (data.success) {
      showToast('✅ ' + data.message, 'success');
      setTimeout(() => location.reload(), 700);
    } else {
      showToast('❌ ' + (data.message || 'Restore failed'), 'danger');
      if (btn) btn.disabled = false;
    }
  } catch (err) {
    showToast('❌ Error: ' + err.message, 'danger');
    if (btn) btn.disabled = false;
  }
}

// ─── Admin Reset Student Password Modal ─────────────────────────────────────
function openResetPasswordModal(id, name = 'Student', email = '') {
  const existing = document.getElementById('resetPwdModal');
  if (existing) existing.remove();

  const safeName = escapeHtml(name);
  const safeEmail = escapeHtml(email);

  const modalHtml = `
    <div id="resetPwdModal" style="position:fixed;inset:0;background:rgba(15,23,42,0.65);backdrop-filter:blur(4px);z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#ffffff;border-radius:16px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.25);width:100%;max-width:440px;overflow:hidden;border:1px solid #e2e8f0;">
        <div style="background:linear-gradient(135deg,#0d1b6e,#1a237e);color:#fff;padding:18px 22px;display:flex;align-items:center;justify-content:space-between;">
          <div>
            <h3 style="margin:0;font-size:16px;font-weight:700;color:#fff;"><i class="fa-solid fa-key"></i> Reset Student Password</h3>
            <div style="font-size:12px;color:rgba(255,255,255,0.8);margin-top:2px;">${safeName}</div>
          </div>
          <button type="button" id="closeResetPwdX" style="background:none;border:none;color:#fff;font-size:20px;cursor:pointer;">&times;</button>
        </div>

        <div style="padding:20px 22px;">
          <p style="font-size:13.5px;color:#334155;margin:0 0 14px 0;line-height:1.5;">
            Generates a new random temporary password for <strong>${safeName}</strong> and invalidates any existing portal sessions.
          </p>

          ${safeEmail ? `
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:#1e293b;margin-bottom:16px;cursor:pointer;">
              <input type="checkbox" id="resetPwdEmailCheck" checked style="width:16px;height:16px;" />
              <span>Also email temporary password to <strong>${safeEmail}</strong></span>
            </label>
          ` : `<div style="font-size:12.5px;color:#b45309;margin-bottom:14px;">No email on file—copy the temporary password once generated.</div>`}

          <div id="resetPwdResultBox" style="display:none;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:14px;margin-bottom:16px;text-align:center;">
            <div style="font-size:11px;text-transform:uppercase;color:#166534;font-weight:700;">Temporary Password (Shown Once)</div>
            <div style="display:flex;align-items:center;justify-content:center;gap:8px;margin-top:6px;">
              <code id="resetPwdValue" style="font-size:20px;font-weight:800;color:#14532d;letter-spacing:1.5px;"></code>
              <button type="button" id="copyResetPwdBtn" class="btn btn-sm btn-ghost" style="padding:4px 10px;">Copy</button>
            </div>
            <div id="resetPwdEmailNote" style="font-size:12px;color:#15803d;margin-top:6px;"></div>
          </div>

          <div style="display:flex;justify-content:flex-end;gap:10px;">
            <button type="button" id="cancelResetPwdBtn" class="btn btn-ghost btn-sm">Close</button>
            <button type="button" id="confirmResetPwdBtn" class="btn btn-primary btn-sm">
              <i class="fa-solid fa-key"></i> Generate Temporary Password
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modal = document.getElementById('resetPwdModal');
  const close = () => modal.remove();
  document.getElementById('closeResetPwdX').addEventListener('click', close);
  document.getElementById('cancelResetPwdBtn').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

  const genBtn = document.getElementById('confirmResetPwdBtn');
  genBtn.addEventListener('click', async () => {
    genBtn.disabled = true;
    genBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Resetting...';
    const sendEmail = Boolean(document.getElementById('resetPwdEmailCheck')?.checked);
    try {
      const res = await fetch(`/admin/students/${id}/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ sendEmail }),
      });
      const data = await res.json();
      if (data.success) {
        document.getElementById('resetPwdValue').textContent = data.tempPassword;
        document.getElementById('resetPwdEmailNote').textContent = data.emailed
          ? `Sent to ${email}`
          : (sendEmail ? 'Email delivery failed—share password manually' : 'Share password securely with student');
        document.getElementById('resetPwdResultBox').style.display = 'block';
        genBtn.style.display = 'none';
        showToast('✅ ' + data.message, 'success');
      } else {
        showToast('❌ ' + (data.message || 'Reset failed'), 'danger');
        genBtn.disabled = false;
        genBtn.innerHTML = '<i class="fa-solid fa-key"></i> Generate Temporary Password';
      }
    } catch (err) {
      showToast('❌ Error: ' + err.message, 'danger');
      genBtn.disabled = false;
      genBtn.innerHTML = '<i class="fa-solid fa-key"></i> Generate Temporary Password';
    }
  });

  document.getElementById('copyResetPwdBtn')?.addEventListener('click', () => {
    const val = document.getElementById('resetPwdValue').textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(val);
    showToast('✅ Temporary password copied to clipboard', 'success');
  });
}

// ─── Deactivate / Activate Student ──────────────────────────────────────────
async function deactivateStudent(id, name, btn) {
  if (!window.confirm('Are you sure you want to deactivate this student account?')) return;
  if (btn) {
    btn.disabled = true;
    btn.dataset.origText = btn.innerHTML;
    btn.innerHTML = '⏳...';
  }
  try {
    const res = await fetch(`/admin/students/${id}/deactivate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    if (res.status === 401) { window.location.href = '/admin/login'; return; }
    const data = await res.json();
    if (data.success) {
      showToast('✅ ' + data.message, 'success');
      setTimeout(() => location.reload(), 700);
    } else {
      showToast('❌ ' + (data.message || 'Deactivation failed'), 'danger');
      if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Deactivate'; }
    }
  } catch (err) {
    showToast('❌ Error: ' + err.message, 'danger');
    if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Deactivate'; }
  }
}

async function activateStudent(id, name, btn) {
  if (btn) {
    btn.disabled = true;
    btn.dataset.origText = btn.innerHTML;
    btn.innerHTML = '⏳...';
  }
  try {
    const res = await fetch(`/admin/students/${id}/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    if (res.status === 401) { window.location.href = '/admin/login'; return; }
    const data = await res.json();
    if (data.success) {
      showToast('✅ ' + data.message, 'success');
      setTimeout(() => location.reload(), 700);
    } else {
      showToast('❌ ' + (data.message || 'Activation failed'), 'danger');
      if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Activate'; }
    }
  } catch (err) {
    showToast('❌ Error: ' + err.message, 'danger');
    if (btn) { btn.disabled = false; btn.innerHTML = btn.dataset.origText || 'Activate'; }
  }
}

// ─── Resend Email Action ──────────────────────────────────────────────────────
async function resendEmail(id, name, btn) {
  if (btn) {
    btn.disabled = true;
    btn.dataset.origText = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';
  }
  try {
    const res = await fetch(`/admin/students/${id}/resend-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    if (res.status === 401) { window.location.href = '/admin/login'; return; }
    const data = await res.json();
    if (data.success) {
      showToast('✅ ' + data.message, 'success');
    } else {
      showToast('❌ ' + (data.message || 'Failed to send email'), 'danger');
    }
  } catch (err) {
    showToast('❌ Error sending email: ' + err.message, 'danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = btn.dataset.origText || '<i class="fa-solid fa-envelope"></i> Resend Email';
    }
  }
}

// ─── Cash Payment Verification Modal ──────────────────────────────────────────
function openCashModal(studentId, studentName = 'Student') {
  const existingModal = document.getElementById('cashPaymentModal');
  if (existingModal) existingModal.remove();
  const safeName = escapeHtml(studentName);

  const modalHtml = `
    <div id="cashPaymentModal" style="position:fixed;inset:0;background:rgba(15,23,42,0.6);backdrop-filter:blur(4px);z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#ffffff;border-radius:16px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.25);width:100%;max-width:460px;overflow:hidden;border:1px solid #e2e8f0;">
        <div style="background:linear-gradient(135deg, #059669 0%, #047857 100%);color:#ffffff;padding:20px 24px;display:flex;align-items:center;gap:14px;">
          <div style="width:44px;height:44px;border-radius:12px;background:rgba(255,255,255,0.2);display:flex;align-items:center;justify-content:center;font-size:20px;">
            <i class="fa-solid fa-money-bill-wave"></i>
          </div>
          <div>
            <h3 style="margin:0;font-size:17px;font-weight:700;color:#ffffff;">Mark Cash Payment Received</h3>
            <div style="font-size:12.5px;opacity:0.9;margin-top:2px;">Verify ₹150 Fee & Activate Student</div>
          </div>
        </div>
        <div style="padding:22px 24px;">
          <div style="background:#f8fafc;border-radius:10px;padding:12px 14px;border:1px solid #e2e8f0;margin-bottom:14px;">
            <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;">Student</div>
            <div style="font-size:15px;font-weight:700;color:#0f172a;margin-top:2px;">${safeName}</div>
          </div>
          <div style="margin-bottom:16px;">
            <label style="display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:6px;">Verification Note (Optional):</label>
            <input type="text" id="cashNoteInput" class="form-control" placeholder="e.g. Paid at front desk receipt #001" />
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end;">
            <button type="button" id="cancelCashModalBtn" class="btn btn-ghost btn-sm">Cancel</button>
            <button type="button" id="confirmCashModalBtn" class="btn btn-success btn-sm" style="background:#059669;border-color:#059669;">
              <i class="fa-solid fa-check"></i> Mark Cash Received
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modalEl = document.getElementById('cashPaymentModal');
  const cancelBtn = document.getElementById('cancelCashModalBtn');
  const confirmBtn = document.getElementById('confirmCashModalBtn');
  const noteInput = document.getElementById('cashNoteInput');

  cancelBtn.addEventListener('click', () => modalEl.remove());
  modalEl.addEventListener('click', (e) => { if (e.target === modalEl) modalEl.remove(); });

  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Processing...';
    try {
      const res = await fetch(`/admin/students/${studentId}/mark-cash-paid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ note: noteInput.value.trim() || '₹150 cash payment verified at library counter' }),
      });
      if (res.status === 401) { window.location.href = '/admin/login'; return; }
      const data = await res.json();
      if (data.success) {
        modalEl.remove();
        showToast('✅ ' + (data.message || 'Payment confirmed!'), 'success');
        setTimeout(() => location.reload(), 900);
      } else {
        showToast('❌ ' + (data.message || 'Verification failed'), 'danger');
        confirmBtn.disabled = false;
        confirmBtn.innerHTML = '<i class="fa-solid fa-check"></i> Mark Cash Received';
      }
    } catch (err) {
      showToast('❌ Error: ' + err.message, 'danger');
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = '<i class="fa-solid fa-check"></i> Mark Cash Received';
    }
  });
}

// Global sidebar bindings (replaces inline onclick attributes)
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.admin-sidebar-toggle').forEach((btn) => {
    btn.addEventListener('click', toggleSidebar);
  });
  const overlay = document.getElementById('sidebarOverlay');
  if (overlay) overlay.addEventListener('click', closeSidebar);
});
