async function writeAdminAudit(db, req, action, targetType, targetId, options = {}) {
  const admin = req.admin || {};
  const businessId = options.businessId ?? req.params.businessId ?? null;
  await db.query(
    `
    INSERT INTO admin_audit_logs (
      actor_admin_id,
      actor_email,
      actor_role,
      action,
      target_type,
      target_id,
      business_id,
      before_value,
      after_value,
      reason,
      ip_address,
      user_agent
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12);
    `,
    [
      admin.id || null,
      admin.email || null,
      admin.role || null,
      action,
      targetType,
      targetId == null ? null : String(targetId),
      businessId == null ? null : Number(businessId),
      options.beforeValue ? JSON.stringify(options.beforeValue) : null,
      options.afterValue ? JSON.stringify(options.afterValue) : null,
      options.reason || req.body?.reason || null,
      req.ip || null,
      req.headers["user-agent"] || null,
    ]
  );
}

module.exports = { writeAdminAudit };
