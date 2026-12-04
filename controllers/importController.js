const csvImportService = require('../services/csvImportService');

const getImportCsvPage = async (req, res) => {
  res.render('admin/import-csv', {
    title: 'Import Students (CSV)',
    admin: req.admin,
    isSuperAdmin: req.admin?.role === 'superadmin',
    libraryName: process.env.LIBRARY_NAME || 'SR Library',
  });
};

const dryRunImportCsv = async (req, res) => {
  try {
    const file1 = req.files?.file1?.[0];
    const file2 = req.files?.file2?.[0];

    if (!file1 || !file1.buffer) {
      return res.status(400).json({
        success: false,
        message: 'Please upload File 1 (Registration form responses CSV).',
      });
    }
    if (!file2 || !file2.buffer) {
      return res.status(400).json({
        success: false,
        message: 'Please upload File 2 (Active students list CSV).',
      });
    }

    const { previewToken, report } = await csvImportService.runImportDryRun(
      file1.buffer,
      file2.buffer,
      req.admin._id
    );

    res.json({
      success: true,
      previewToken,
      report,
    });
  } catch (err) {
    console.error('CSV dry run error:', err);
    res.status(400).json({
      success: false,
      message: err.message || 'Failed to parse CSV files for dry run.',
    });
  }
};

const downloadDryRunCsv = async (req, res) => {
  try {
    const entry = csvImportService.getStagedPreview(req.params.token, req.admin._id);
    if (!entry) {
      return res.status(404).send('Dry run report expired or not found. Please run Dry Run again.');
    }
    const csv = csvImportService.buildDryRunReportCsv(entry.report);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="dry-run-report-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).send('Failed to generate report CSV.');
  }
};

const confirmImportCsv = async (req, res) => {
  try {
    const previewToken = String(req.body?.previewToken || '').trim();
    const sendWelcomeEmails = Boolean(req.body?.sendWelcomeEmails === true || req.body?.sendWelcomeEmails === 'true');

    if (!previewToken) {
      return res.status(400).json({
        success: false,
        message: 'Missing dry-run preview token. Please run Dry Run first.',
      });
    }

    const summary = await csvImportService.executeConfirmedImport(
      previewToken,
      req.admin,
      { sendWelcomeEmails }
    );

    res.json({
      success: true,
      message: `Successfully imported ${summary.createdCount} student(s).`,
      summary,
    });
  } catch (err) {
    console.error('CSV confirm import error:', err);
    res.status(400).json({
      success: false,
      message: err.message || 'CSV import failed.',
    });
  }
};

module.exports = {
  getImportCsvPage,
  dryRunImportCsv,
  downloadDryRunCsv,
  confirmImportCsv,
};
