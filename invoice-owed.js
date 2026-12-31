// What a customer owes on an invoice: the amount, plus sales tax, less what has been paid.
// Every balance on the platform (Command Center, receivables, aging, exports, the call panel,
// closeout and the assistant's data) uses this one definition, so the figures agree.
// `hasTax` is false only for an old database that has no tax_amount column yet.
const hasTaxColumn = db => db.prepare('PRAGMA table_info(invoices)').all().some(c => c.name === 'tax_amount');
const owedSql = hasTax => (hasTax ? 'COALESCE(amount,0)+COALESCE(tax_amount,0)' : 'COALESCE(amount,0)');
const balanceSql = hasTax => `((${owedSql(hasTax)})-COALESCE(paid_amount,0))`;
module.exports = { hasTaxColumn, owedSql, balanceSql };
