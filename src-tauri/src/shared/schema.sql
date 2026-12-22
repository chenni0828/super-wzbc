CREATE TABLE accounts (
    provider_id        TEXT PRIMARY KEY,
    status             TEXT NOT NULL,
    account_identifier TEXT,
    display_name       TEXT,
    class_name         TEXT,
    major_name         TEXT,
    last_verified_at   TEXT,
    status_detail      TEXT,
    clear_webview_next INTEGER NOT NULL DEFAULT 0,
    updated_at         TEXT NOT NULL
);

CREATE TABLE account_sub_sessions (
    provider_id TEXT NOT NULL REFERENCES accounts(provider_id) ON DELETE CASCADE,
    service_id  TEXT NOT NULL,
    label       TEXT NOT NULL,
    host        TEXT NOT NULL,
    status      TEXT NOT NULL,
    detail      TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider_id, service_id)
);

CREATE TABLE schedule_settings (
    id                      INTEGER PRIMARY KEY CHECK (id = 1),
    academic_year           TEXT,
    term_code               TEXT,
    semester_label          TEXT,
    semester_start_date     TEXT,
    total_weeks             INTEGER NOT NULL DEFAULT 18,
    current_week_override   INTEGER,
    show_weekend            INTEGER NOT NULL DEFAULT 1,
    show_non_current_week   INTEGER NOT NULL DEFAULT 0,
    morning_sections        INTEGER NOT NULL DEFAULT 4,
    afternoon_sections      INTEGER NOT NULL DEFAULT 4,
    evening_sections        INTEGER NOT NULL DEFAULT 4,
    week_start_day          INTEGER NOT NULL DEFAULT 1,
    uniform_period_duration INTEGER NOT NULL DEFAULT 0,
    period_duration_minutes INTEGER NOT NULL DEFAULT 45,
    updated_at              TEXT NOT NULL
);

CREATE TABLE schedule_period_times (
    section    INTEGER PRIMARY KEY,
    start_time TEXT NOT NULL,
    end_time   TEXT NOT NULL
);

CREATE TABLE schedule_sync_meta (
    account_key TEXT NOT NULL,
    academic_year TEXT NOT NULL,
    term_code TEXT NOT NULL,
    semester_label TEXT,
    last_synced_at TEXT,
    PRIMARY KEY(account_key,academic_year,term_code)
);

CREATE TABLE schedule_courses (
    scope             TEXT NOT NULL,
    source            TEXT NOT NULL CHECK (source IN ('jwxt', 'local')),
    course_id         TEXT NOT NULL,
    name              TEXT NOT NULL,
    teacher           TEXT,
    location          TEXT,
    campus            TEXT,
    course_code       TEXT,
    course_mark       TEXT,
    course_mark_label TEXT,
    credits           TEXT,
    course_nature     TEXT,
    teaching_class    TEXT,
    weekday           INTEGER NOT NULL,
    start_section     INTEGER NOT NULL,
    end_section       INTEGER NOT NULL,
    weeks_json        TEXT NOT NULL,
    weeks_mask        INTEGER NOT NULL DEFAULT 0,
    weeks_text        TEXT,
    note              TEXT,
    sort_order        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, source, course_id)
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

CREATE TABLE schedule_hidden_courses (
    scope TEXT NOT NULL,
    course_id TEXT NOT NULL,
    hidden_at TEXT NOT NULL,
    PRIMARY KEY (scope, course_id)
);

CREATE TABLE exam_sync_scopes (
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    exam_type_id   TEXT NOT NULL DEFAULT '',
    semester_label TEXT,
    last_synced_at TEXT,
    account_key TEXT,
    can_match_rescheduled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (academic_year, term_code, exam_type_id)
);

CREATE TABLE exam_items (
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    exam_type_id   TEXT NOT NULL DEFAULT '',
    exam_id        TEXT NOT NULL,
    course_name    TEXT NOT NULL,
    exam_name      TEXT NOT NULL,
    starts_at      TEXT NOT NULL,
    ends_at        TEXT NOT NULL,
    location       TEXT,
    campus         TEXT,
    exam_method    TEXT,
    retake_flag    TEXT,
    course_code    TEXT,
    teaching_class TEXT,
    college        TEXT,
    note           TEXT,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    exam_number TEXT,
    PRIMARY KEY (academic_year, term_code, exam_type_id, exam_id),
    FOREIGN KEY (academic_year, term_code, exam_type_id)
        REFERENCES exam_sync_scopes(academic_year, term_code, exam_type_id)
        ON DELETE CASCADE
);

CREATE TABLE electricity_preferences (
    id                 INTEGER PRIMARY KEY CHECK (id = 1),
    custom_room_alias  TEXT,
    tariff_cny_per_kwh REAL,
    updated_at         TEXT NOT NULL
);

CREATE TABLE electricity_summary (
    id                     INTEGER PRIMARY KEY CHECK (id = 1),
    room_label             TEXT,
    remaining_kwh          REAL,
    avg_daily_kwh          REAL,
    estimated_days_left    INTEGER,
    predicted_depletion_at TEXT,
    total_used_kwh         REAL,
    total_recharged_kwh    REAL,
    latest_reading_date    TEXT,
    last_synced_at         TEXT
);

CREATE TABLE electricity_usage_records (
    record_id         TEXT PRIMARY KEY,
    date              TEXT NOT NULL,
    kind              TEXT NOT NULL,
    delta_kwh         REAL NOT NULL,
    balance_after_kwh REAL NOT NULL,
    sort_order        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE electricity_recharge_records (
    record_id  TEXT PRIMARY KEY,
    timestamp  TEXT NOT NULL,
    amount_cny REAL NOT NULL,
    room       TEXT NOT NULL,
    status     TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE task_sync_meta (
    sync_scope          TEXT PRIMARY KEY CHECK (sync_scope IN ('near', 'full')),
    cache_generate_time TEXT,
    last_synced_at      TEXT,
    failed_courses      INTEGER,
    sync_warning        TEXT
);

CREATE TABLE task_items (
    sync_scope      TEXT NOT NULL CHECK (sync_scope IN ('near', 'full')),
    task_id         TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    title           TEXT NOT NULL,
    course_name     TEXT,
    course_id       TEXT,
    source_provider TEXT NOT NULL,
    due_at          TEXT,
    time_range      TEXT,
    remain_hint     TEXT,
    question_num    INTEGER,
    action_url      TEXT,
    status          TEXT NOT NULL,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (sync_scope, task_id)
);

CREATE TABLE task_ignored_tasks (
    task_id      TEXT PRIMARY KEY,
    aggregate_id INTEGER,
    title        TEXT NOT NULL,
    course_name  TEXT,
    course_id    TEXT,
    event_type   TEXT,
    due_at       TEXT,
    ignored_at   TEXT NOT NULL,
    sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE task_ignored_courses (
    course_key  TEXT PRIMARY KEY,
    course_id   TEXT,
    course_name TEXT NOT NULL,
    ignored_at  TEXT NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE library_my_seat (
    id                      INTEGER PRIMARY KEY CHECK (id = 1),
    has_seat                INTEGER NOT NULL DEFAULT 0,
    zone                    TEXT,
    subarea                 TEXT,
    seat_number             TEXT,
    seat_label              TEXT,
    seat_id                 TEXT,
    start_time              TEXT,
    days_since_start        INTEGER,
    total_attendance_days   INTEGER,
    absence_days            INTEGER,
    remaining_absence_quota INTEGER,
    attendance_target_days  INTEGER NOT NULL DEFAULT 22,
    cycle_total_days        INTEGER NOT NULL DEFAULT 30,
    check_in_time           TEXT,
    checked_in_today        INTEGER NOT NULL DEFAULT 0,
    my_seat_synced_at       TEXT,
    last_selected_zone      TEXT,
    cache_last_synced_at    TEXT
);

CREATE TABLE library_zones (
    zone            TEXT PRIMARY KEY,
    building        TEXT NOT NULL,
    available_count INTEGER NOT NULL DEFAULT 0,
    total_count     INTEGER NOT NULL DEFAULT 0,
    fetched_at      TEXT NOT NULL
);

CREATE TABLE library_seats (
    zone        TEXT NOT NULL REFERENCES library_zones(zone) ON DELETE CASCADE,
    seat_id     TEXT NOT NULL,
    building    TEXT NOT NULL,
    subarea     TEXT NOT NULL,
    desk        TEXT NOT NULL,
    seat_number TEXT NOT NULL,
    status      TEXT NOT NULL,
    PRIMARY KEY (zone, seat_id)
);

CREATE TABLE qb_banks (
    id                        TEXT PRIMARY KEY,
    name                      TEXT NOT NULL,
    description               TEXT,
    -- 历史兼容保留列（v8 不删列以保障旧库无损升级/降级）；教务课程信息由 qb_bank_exam_links.course_name 维护。
    course_name               TEXT,
    target_exam_date          TEXT,
    shuffle_options_default   INTEGER NOT NULL DEFAULT 0,
    wrong_auto_resolve_streak INTEGER NOT NULL DEFAULT 2,
    created_at                TEXT NOT NULL,
    updated_at                TEXT NOT NULL,
    daily_new_limit           INTEGER NOT NULL DEFAULT 20,
    daily_plan_mode           TEXT NOT NULL DEFAULT 'auto' CHECK (daily_plan_mode IN ('auto', 'custom')),
    exam_finish_buffer_days   INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE qb_questions (
    grading_revision INTEGER NOT NULL DEFAULT 1,
    id            TEXT PRIMARY KEY,
    bank_id       TEXT NOT NULL REFERENCES qb_banks(id) ON DELETE CASCADE,
    question_type TEXT NOT NULL CHECK (question_type IN (
        'single_choice', 'multiple_choice', 'true_false',
        'fill_blank', 'open_ended'
    )),
    type_label    TEXT NOT NULL DEFAULT '',
    chapter       TEXT NOT NULL DEFAULT '',
    section       TEXT NOT NULL DEFAULT '',
    order_in_bank INTEGER NOT NULL DEFAULT 0,
    stem          TEXT NOT NULL,
    options_json  TEXT,
    answer_json   TEXT NOT NULL,
    explanation   TEXT,
    user_note     TEXT,
    media_json    TEXT,
    fingerprint   TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);

CREATE VIRTUAL TABLE qb_questions_fts USING fts5(
    stem,
    options_json,
    explanation,
    user_note,
    content='qb_questions',
    content_rowid='rowid',
    tokenize='trigram'
);

CREATE TABLE qb_question_states (
    question_id          TEXT PRIMARY KEY REFERENCES qb_questions(id) ON DELETE CASCADE,
    bank_id              TEXT NOT NULL REFERENCES qb_banks(id) ON DELETE CASCADE,
    attempts_count       INTEGER NOT NULL DEFAULT 0,
    correct_count        INTEGER NOT NULL DEFAULT 0,
    wrong_count          INTEGER NOT NULL DEFAULT 0,
    consecutive_correct  INTEGER NOT NULL DEFAULT 0,
    is_wrong             INTEGER NOT NULL DEFAULT 0,
    is_favorite          INTEGER NOT NULL DEFAULT 0,
    last_result          TEXT,
    last_answered_at     TEXT,
    srs_stage            INTEGER NOT NULL DEFAULT 0,
    srs_ease             REAL NOT NULL DEFAULT 2.5,
    srs_interval_minutes INTEGER NOT NULL DEFAULT 0,
    srs_due_at           TEXT,
    wrong_reason TEXT
    CHECK (wrong_reason IN ('wrong', 'unknown'))
);

CREATE TABLE qb_practice_sessions (
    id                TEXT PRIMARY KEY,
    bank_id           TEXT NOT NULL REFERENCES qb_banks(id) ON DELETE CASCADE,
    mode              TEXT NOT NULL CHECK (mode IN (
        'sequential', 'random', 'topic', 'memorize', 'wrong', 'favorite', 'ebbinghaus'
    )),
    filter_json       TEXT,
    question_ids_json TEXT NOT NULL,
    current_index     INTEGER NOT NULL DEFAULT 0,
    answered_count    INTEGER NOT NULL DEFAULT 0,
    correct_count     INTEGER NOT NULL DEFAULT 0,
    status            TEXT NOT NULL CHECK (status IN ('active', 'completed')),
    started_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    current_slot_id TEXT,
    effective_shuffle_options INTEGER,
    unknown_count INTEGER NOT NULL DEFAULT 0,
    study_day TEXT
);

CREATE TABLE qb_exam_sessions (
    id               TEXT PRIMARY KEY,
    bank_id          TEXT NOT NULL REFERENCES qb_banks(id) ON DELETE CASCADE,
    title            TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    total_score      REAL NOT NULL,
    earned_score     REAL,
    config_json      TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('in_progress', 'pending_self_grade', 'completed')),
    started_at       TEXT NOT NULL,
    submitted_at     TEXT,
    elapsed_seconds  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE qb_review_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_id     TEXT NOT NULL REFERENCES qb_banks(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES qb_questions(id) ON DELETE CASCADE,
    source_mode TEXT NOT NULL,
    rating      INTEGER NOT NULL,
    is_correct  INTEGER NOT NULL,
    answered_at TEXT NOT NULL,
    result TEXT
    CHECK (result IN ('correct', 'wrong', 'unknown', 'partial')),
    is_in_session_retry INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE qb_practice_slots (
    session_id        TEXT NOT NULL REFERENCES qb_practice_sessions(id) ON DELETE CASCADE,
    slot_id           TEXT NOT NULL,
    question_id       TEXT NOT NULL REFERENCES qb_questions(id) ON DELETE CASCADE,
    position          INTEGER NOT NULL,
    retry_of          TEXT,
    user_answer_json  TEXT,
    result            TEXT CHECK (result IN ('correct', 'wrong', 'unknown', 'partial')),
    rated_value       INTEGER,
    can_override      INTEGER NOT NULL DEFAULT 0,
    revealed          INTEGER NOT NULL DEFAULT 0,
    review_log_id     INTEGER REFERENCES qb_review_logs(id) ON DELETE SET NULL,
    prior_state_json  TEXT,
    applied_state_json TEXT,
    PRIMARY KEY (session_id, slot_id)
);

CREATE TABLE qb_bank_exam_links (
    bank_id          TEXT PRIMARY KEY REFERENCES qb_banks(id) ON DELETE CASCADE,
    account_key      TEXT NOT NULL,
    academic_year    TEXT NOT NULL,
    term_code        TEXT NOT NULL,
    exam_type_id     TEXT NOT NULL,
    exam_id          TEXT NOT NULL,
    exam_number      TEXT,
    course_name      TEXT NOT NULL,
    course_code      TEXT,
    exam_name        TEXT NOT NULL,
    teaching_class   TEXT,
    retake_flag      TEXT,
    starts_at        TEXT NOT NULL,
    ends_at          TEXT NOT NULL,
    confirmed_at     TEXT NOT NULL,
    needs_review     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE qb_exam_items (
    exam_id TEXT NOT NULL REFERENCES qb_exam_sessions(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL,
    item_order INTEGER NOT NULL,
    max_score REAL NOT NULL,
    user_answer_json TEXT,
    is_flagged INTEGER NOT NULL DEFAULT 0,
    is_correct INTEGER,
    earned_score REAL,
    grading_revision INTEGER NOT NULL,
    question_type TEXT NOT NULL,
    chapter TEXT NOT NULL,
    section TEXT NOT NULL,
    order_in_bank INTEGER NOT NULL,
    stem TEXT NOT NULL,
    options_json TEXT,
    answer_json TEXT NOT NULL,
    explanation TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    type_label TEXT NOT NULL,
    PRIMARY KEY (exam_id, question_id)
);

CREATE TABLE countdown_items (
    id                TEXT PRIMARY KEY,
    title             TEXT NOT NULL,
    target_date       TEXT NOT NULL,
    category          TEXT NOT NULL DEFAULT 'life'
                      CHECK (category IN ('study', 'holiday', 'life', 'anniversary')),
    repeat_rule       TEXT NOT NULL DEFAULT 'none'
                      CHECK (repeat_rule IN ('none', 'weekly', 'monthly', 'yearly')),
    start_date        TEXT,
    include_start_day INTEGER NOT NULL DEFAULT 0,
    is_pinned         INTEGER NOT NULL DEFAULT 0,
    note              TEXT,
    source_exam_ref   TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE INDEX idx_schedule_courses_weekday
    ON schedule_courses(source, weekday, start_section);

CREATE INDEX idx_exam_items_starts_at
    ON exam_items(starts_at);

CREATE INDEX idx_electricity_usage_date
    ON electricity_usage_records(date DESC, sort_order ASC);

CREATE INDEX idx_electricity_recharge_ts
    ON electricity_recharge_records(timestamp DESC, sort_order ASC);

CREATE INDEX idx_task_items_scope_due
    ON task_items(sync_scope, status, due_at);

CREATE INDEX idx_task_items_course
    ON task_items(course_id);

CREATE INDEX idx_library_seats_zone_status
    ON library_seats(zone, status);

CREATE INDEX idx_library_seats_lookup
    ON library_seats(zone, subarea, seat_number);

CREATE UNIQUE INDEX idx_qb_questions_bank_fp
    ON qb_questions(bank_id, fingerprint);

CREATE INDEX idx_qb_questions_bank_order
    ON qb_questions(bank_id, order_in_bank);

CREATE INDEX idx_qb_questions_filter
    ON qb_questions(bank_id, question_type, type_label, chapter, section);

CREATE INDEX idx_qb_states_due ON qb_question_states(bank_id, srs_due_at);

CREATE INDEX idx_qb_states_wrong ON qb_question_states(bank_id, is_wrong);

CREATE INDEX idx_qb_states_fav ON qb_question_states(bank_id, is_favorite);

CREATE INDEX idx_qb_practice_bank_mode
    ON qb_practice_sessions(bank_id, mode, status, updated_at DESC);

CREATE INDEX idx_qb_exam_bank_time
    ON qb_exam_sessions(bank_id, started_at DESC);

CREATE INDEX idx_qb_logs_bank_time
    ON qb_review_logs(bank_id, answered_at DESC);

CREATE INDEX idx_qb_logs_question_id ON qb_review_logs(question_id, id DESC);

CREATE INDEX idx_qb_practice_slot_position ON qb_practice_slots(session_id, position);

CREATE INDEX idx_qb_practice_slot_question ON qb_practice_slots(question_id);

CREATE INDEX idx_qb_review_logs_question_time
    ON qb_review_logs(bank_id, question_id, answered_at);

CREATE INDEX idx_qb_practice_active ON qb_practice_sessions(bank_id, mode, study_day)
    WHERE status = 'active';

CREATE UNIQUE INDEX idx_qb_exam_items_order ON qb_exam_items(exam_id,item_order);

CREATE INDEX idx_countdown_items_pin_date
    ON countdown_items(is_pinned DESC, target_date ASC);

CREATE TRIGGER trg_qb_questions_ai AFTER INSERT ON qb_questions BEGIN
    INSERT INTO qb_questions_fts(rowid, stem, options_json, explanation, user_note)
    VALUES (
        new.rowid,
        new.stem,
        COALESCE(new.options_json, ''),
        COALESCE(new.explanation, ''),
        COALESCE(new.user_note, '')
    );
END;

CREATE TRIGGER trg_qb_questions_ad AFTER DELETE ON qb_questions BEGIN
    INSERT INTO qb_questions_fts(qb_questions_fts, rowid, stem, options_json, explanation, user_note)
    VALUES (
        'delete',
        old.rowid,
        old.stem,
        COALESCE(old.options_json, ''),
        COALESCE(old.explanation, ''),
        COALESCE(old.user_note, '')
    );
END;

CREATE TRIGGER trg_qb_questions_au AFTER UPDATE OF stem, options_json, explanation, user_note ON qb_questions BEGIN
    INSERT INTO qb_questions_fts(qb_questions_fts, rowid, stem, options_json, explanation, user_note)
    VALUES (
        'delete',
        old.rowid,
        old.stem,
        COALESCE(old.options_json, ''),
        COALESCE(old.explanation, ''),
        COALESCE(old.user_note, '')
    );
    INSERT INTO qb_questions_fts(rowid, stem, options_json, explanation, user_note)
    VALUES (
        new.rowid,
        new.stem,
        COALESCE(new.options_json, ''),
        COALESCE(new.explanation, ''),
        COALESCE(new.user_note, '')
    );
END;

-- 只有改变作答或判分依据才产生新版本，章节、解析和笔记不影响版本。
CREATE TRIGGER trg_qb_grading_revision
AFTER UPDATE OF question_type, stem, options_json, answer_json ON qb_questions
WHEN OLD.question_type IS NOT NEW.question_type OR OLD.stem IS NOT NEW.stem
  OR OLD.options_json IS NOT NEW.options_json OR OLD.answer_json IS NOT NEW.answer_json
BEGIN
    UPDATE qb_questions SET grading_revision = OLD.grading_revision + 1 WHERE id = NEW.id;
END;
