-- Adds the 'human_review' case disposition (HANDOFF.md §1: sanctions/mule-network alerts, and
-- any alert the deterministic policy can't clear, always go to a human - this is the state for
-- "the agent is done, a human decides", distinct from 'pending' = "not yet decided at all").
ALTER TABLE cases DROP CONSTRAINT cases_disposition_check;
ALTER TABLE cases ADD CONSTRAINT cases_disposition_check
  CHECK (disposition IN ('pending','auto_cleared','cleared','escalated','sar_approved','sar_rejected','human_review'));

-- One alert belongs to at most one case; without this, a race between two sibling alerts'
-- investigate jobs could each decide they're first and double-claim one alert into two cases.
CREATE UNIQUE INDEX case_alerts_alert_unique ON case_alerts (alert_id);
