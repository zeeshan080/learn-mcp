-- 0013: the year-end report as an MCP task (step 14).
--
--   to_year        a report can now cover several years (year .. to_year)
--   input_request  the question the task is asking its starter while status = 'input_required'
--                  (a confirmation for reports over more than one year), shown by tasks/get
--   statuses       'input_required' (waiting for that answer) and 'cancelled' (tasks/cancel,
--                  a "no", no answer in time, or the starter removed while it waited)

ALTER TABLE reports ADD COLUMN to_year integer;
ALTER TABLE reports ADD CONSTRAINT reports_to_year_check CHECK (to_year IS NULL OR (to_year >= year AND to_year <= 2100));
ALTER TABLE reports ADD COLUMN input_request jsonb;

ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check CHECK (
  status IN ('running', 'input_required', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')
);
