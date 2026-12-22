ALTER TABLE schedule_sync_meta RENAME TO old_schedule_meta;
ALTER TABLE schedule_unscheduled_courses RENAME TO old_practice;
CREATE TABLE schedule_sync_meta (
    account_key TEXT NOT NULL,
    academic_year TEXT NOT NULL,
    term_code TEXT NOT NULL,
    semester_label TEXT,
    last_synced_at TEXT,
    PRIMARY KEY(account_key,academic_year,term_code)
);
CREATE TABLE schedule_unscheduled_courses (
    scope TEXT NOT NULL,
    course_id TEXT NOT NULL,
    name        TEXT NOT NULL,
    teacher     TEXT,
    weeks_text  TEXT,
    credits     TEXT,
    campus      TEXT,
    category    TEXT,
    description TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope,course_id)
);
CREATE TABLE schedule_changes (
 id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL,
 original TEXT NOT NULL, proposed TEXT NOT NULL, dismissed INTEGER NOT NULL DEFAULT 0,
 UNIQUE(scope,original,proposed)
);
CREATE TABLE schedule_timeline (
 scope TEXT PRIMARY KEY, start_date TEXT, total INTEGER NOT NULL, override_week INTEGER
);
CREATE TABLE schedule_attempts (
 scope TEXT PRIMARY KEY, state TEXT NOT NULL, attempted_at TEXT NOT NULL
);
INSERT INTO schedule_sync_meta SELECT account_key, academic_year,term_code,semester_label,last_synced_at FROM old_schedule_meta WHERE academic_year IS NOT NULL AND term_code IS NOT NULL;
UPDATE schedule_courses SET scope=COALESCE((SELECT json_array(account_key,academic_year,term_code) FROM schedule_sync_meta),'legacy') WHERE source='jwxt' AND scope='';
INSERT INTO schedule_unscheduled_courses SELECT COALESCE((SELECT json_array(account_key,academic_year,term_code) FROM schedule_sync_meta),'legacy'),p.* FROM old_practice p;
INSERT INTO schedule_timeline SELECT json_array(m.account_key,m.academic_year,m.term_code),s.semester_start_date,s.total_weeks,s.current_week_override FROM schedule_settings s JOIN schedule_sync_meta m ON (s.academic_year IS NULL OR s.academic_year=m.academic_year) AND (s.term_code IS NULL OR s.term_code=m.term_code);
DROP TABLE old_schedule_meta;
DROP TABLE old_practice;
