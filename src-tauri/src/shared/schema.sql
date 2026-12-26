-- =============================================================================
-- SuperWZBC v0.3.0 SQLite Schema (v2, superwzbc_v3.db)
--
-- 分层隔离设计：
--   Layer A：本机私有与运维表（绝对禁止云端同步）
--   Layer B：洁净可同步业务表（按 owner_space_id 隔离，彻底去除 account_key /
--            action_url / 宿舍房号 / 充值流水 / 座位凭证等任何敏感字段）
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Layer A: 本机运行时、账号会话、同步队列与私有详情（永不上传云端）
-- -----------------------------------------------------------------------------

CREATE TABLE local_runtime_state (
    id                    INTEGER PRIMARY KEY CHECK (id = 1),
    active_owner_space_id TEXT NOT NULL DEFAULT 'local',
    device_id             TEXT NOT NULL,
    updated_at            TEXT NOT NULL
);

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

CREATE TABLE cloud_sessions (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    user_id          TEXT NOT NULL,
    email            TEXT NOT NULL,
    display_name     TEXT,
    school_id        TEXT NOT NULL,
    owner_space_id   TEXT NOT NULL,
    role             TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    mfa_enabled      INTEGER NOT NULL DEFAULT 0,
    last_verified_at TEXT,
    updated_at       TEXT NOT NULL
);

CREATE TABLE local_fetch_policies (
    module_id        TEXT PRIMARY KEY,
    frequency        TEXT NOT NULL CHECK (frequency IN (
        'daily_midnight', 'every_login', 'daily_first_login',
        'daily_first_open', 'interval', 'manual', 'off'
    )),
    interval_minutes INTEGER,
    enabled          INTEGER NOT NULL DEFAULT 1,
    last_run_at      TEXT,
    last_status      TEXT,
    last_message     TEXT,
    next_due_at      TEXT,
    updated_at       TEXT NOT NULL
);

CREATE TABLE local_fetch_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    category   TEXT NOT NULL CHECK (category IN ('local_fetch', 'cloud_sync', 'backup_restore')),
    module_id  TEXT NOT NULL,
    status     TEXT NOT NULL,
    detail     TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE sync_state (
    owner_space_id          TEXT PRIMARY KEY,
    cloud_version           INTEGER NOT NULL DEFAULT 0,
    last_full_sync_at       TEXT,
    last_progress_sync_at   TEXT,
    last_payload_hash       TEXT,
    last_progress_event_id  TEXT,
    auto_sync_window_minute INTEGER NOT NULL DEFAULT 30,
    campus_switch_paused    INTEGER NOT NULL DEFAULT 0,
    updated_at              TEXT NOT NULL
);

CREATE TABLE sync_outbox (
    op_id          TEXT PRIMARY KEY,
    owner_space_id TEXT NOT NULL,
    lane           TEXT NOT NULL CHECK (lane IN ('full_backup', 'learning_progress')),
    entity_type    TEXT NOT NULL,
    entity_id      TEXT NOT NULL,
    op_type        TEXT NOT NULL,
    base_revision  INTEGER NOT NULL DEFAULT 0,
    payload_json   TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'sending', 'frozen', 'failed')),
    batch_id       TEXT,
    retry_count    INTEGER NOT NULL DEFAULT 0,
    last_error     TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
);

CREATE TABLE sync_conflicts (
    conflict_id    TEXT PRIMARY KEY,
    owner_space_id TEXT NOT NULL,
    entity_type    TEXT NOT NULL,
    entity_id      TEXT NOT NULL,
    field_name     TEXT NOT NULL,
    base_json      TEXT,
    local_json     TEXT,
    remote_json    TEXT,
    status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolution     TEXT,
    created_at     TEXT NOT NULL,
    resolved_at    TEXT
);

-- 本机课表增量拉取差异审核队列与探测状态（纯本机，不同步）
CREATE TABLE schedule_pending_diffs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    original       TEXT NOT NULL,
    proposed       TEXT NOT NULL,
    dismissed      INTEGER NOT NULL DEFAULT 0,
    UNIQUE (owner_space_id, academic_year, term_code, original, proposed)
);

CREATE TABLE schedule_attempts (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    state          TEXT NOT NULL,
    attempted_at   TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, academic_year, term_code)
);

-- 本机学习通待办认证跳转链接隔离表（彻底避免 task_items 携带登录参数 action_url）
CREATE TABLE task_local_actions (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    sync_scope     TEXT NOT NULL CHECK (sync_scope = 'full'),
    task_id        TEXT NOT NULL,
    action_url     TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, sync_scope, task_id)
);

-- 本机电费完整明细缓存（房间号与人民币充值记录严格留存本机，云端仅同步脱敏摘要 campus_snapshots）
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

-- 本机图书馆座位完整操作缓存（含 seat_id 预约操作上下文，云端仅同步脱敏摘要 campus_snapshots）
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

-- 本机刷题草稿、翻页游标与临场复习日志（云端不建逐题槽位表）
CREATE TABLE qb_practice_sessions (
    id                        TEXT PRIMARY KEY,
    owner_space_id            TEXT NOT NULL DEFAULT 'local',
    bank_id                   TEXT NOT NULL,
    mode                      TEXT NOT NULL CHECK (mode IN (
        'sequential', 'random', 'topic', 'memorize', 'wrong', 'favorite', 'ebbinghaus'
    )),
    filter_json               TEXT,
    question_ids_json         TEXT NOT NULL,
    current_index             INTEGER NOT NULL DEFAULT 0,
    answered_count            INTEGER NOT NULL DEFAULT 0,
    correct_count             INTEGER NOT NULL DEFAULT 0,
    status                    TEXT NOT NULL CHECK (status IN ('active', 'completed')),
    started_at                TEXT NOT NULL,
    updated_at                TEXT NOT NULL,
    current_slot_id           TEXT,
    effective_shuffle_options INTEGER,
    unknown_count             INTEGER NOT NULL DEFAULT 0,
    study_day                 TEXT
);

CREATE TABLE qb_review_logs (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_space_id      TEXT NOT NULL DEFAULT 'local',
    bank_id             TEXT NOT NULL,
    question_id         TEXT NOT NULL,
    source_mode         TEXT NOT NULL,
    rating              INTEGER NOT NULL,
    is_correct          INTEGER NOT NULL,
    answered_at         TEXT NOT NULL,
    result              TEXT CHECK (result IN ('correct', 'wrong', 'unknown', 'partial')),
    is_in_session_retry INTEGER NOT NULL DEFAULT 0,
    learning_event_id   TEXT
);

CREATE TABLE qb_practice_slots (
    session_id         TEXT NOT NULL REFERENCES qb_practice_sessions(id) ON DELETE CASCADE,
    slot_id            TEXT NOT NULL,
    question_id        TEXT NOT NULL,
    position           INTEGER NOT NULL,
    retry_of           TEXT,
    user_answer_json   TEXT,
    result             TEXT CHECK (result IN ('correct', 'wrong', 'unknown', 'partial')),
    rated_value        INTEGER,
    can_override       INTEGER NOT NULL DEFAULT 0,
    revealed           INTEGER NOT NULL DEFAULT 0,
    review_log_id      INTEGER REFERENCES qb_review_logs(id) ON DELETE SET NULL,
    prior_state_json   TEXT,
    applied_state_json TEXT,
    PRIMARY KEY (session_id, slot_id)
);

-- -----------------------------------------------------------------------------
-- Layer B: 洁净可同步业务表（按 owner_space_id 隔离，绝不含敏感认证字段）
-- -----------------------------------------------------------------------------

CREATE TABLE app_preferences (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    pref_key       TEXT NOT NULL,
    value_json     TEXT NOT NULL,
    revision       INTEGER NOT NULL DEFAULT 1,
    updated_at     TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, pref_key)
);

-- 脱敏后的电费余额摘要与图书馆座位状态摘要（供云同步副本与网页只读视图）
CREATE TABLE campus_snapshots (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    snapshot_type  TEXT NOT NULL CHECK (snapshot_type IN ('electricity_summary', 'library_seat_summary')),
    origin         TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica')),
    payload_json   TEXT NOT NULL,
    synced_at      TEXT,
    revision       INTEGER NOT NULL DEFAULT 1,
    updated_at     TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, snapshot_type)
);

CREATE TABLE schedule_settings (
    owner_space_id          TEXT PRIMARY KEY DEFAULT 'local',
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
    revision                INTEGER NOT NULL DEFAULT 1,
    updated_at              TEXT NOT NULL
);

CREATE TABLE schedule_period_times (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    section        INTEGER NOT NULL,
    start_time     TEXT NOT NULL,
    end_time       TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, section)
);

-- 合并旧 schedule_sync_meta + schedule_timeline，彻底移除 account_key 与拼接 scope
CREATE TABLE schedule_terms (
    owner_space_id        TEXT NOT NULL DEFAULT 'local',
    academic_year         TEXT NOT NULL,
    term_code             TEXT NOT NULL,
    origin                TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica', 'manual')),
    semester_label        TEXT,
    semester_start_date   TEXT,
    total_weeks           INTEGER NOT NULL DEFAULT 18,
    current_week_override INTEGER,
    last_synced_at        TEXT,
    revision              INTEGER NOT NULL DEFAULT 1,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, academic_year, term_code)
);

CREATE TABLE schedule_courses (
    owner_space_id    TEXT NOT NULL DEFAULT 'local',
    academic_year     TEXT NOT NULL,
    term_code         TEXT NOT NULL,
    source            TEXT NOT NULL CHECK (source IN ('jwxt', 'local')),
    origin            TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica', 'manual')),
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
    revision          INTEGER NOT NULL DEFAULT 1,
    updated_at        TEXT NOT NULL,
    deleted_at        TEXT,
    PRIMARY KEY (owner_space_id, academic_year, term_code, source, course_id)
);

CREATE TABLE schedule_unscheduled_courses (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    origin         TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica', 'manual')),
    course_id      TEXT NOT NULL,
    name           TEXT NOT NULL,
    teacher        TEXT,
    weeks_text     TEXT,
    credits        TEXT,
    campus         TEXT,
    category       TEXT,
    description    TEXT,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_space_id, academic_year, term_code, course_id)
);

CREATE TABLE schedule_hidden_courses (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    course_id      TEXT NOT NULL,
    hidden_at      TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, academic_year, term_code, course_id)
);

-- 替代旧 exam_sync_scopes，彻底移除 account_key
CREATE TABLE exam_terms (
    owner_space_id        TEXT NOT NULL DEFAULT 'local',
    academic_year         TEXT NOT NULL,
    term_code             TEXT NOT NULL,
    exam_type_id          TEXT NOT NULL DEFAULT '',
    origin                TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica')),
    semester_label        TEXT,
    last_synced_at        TEXT,
    can_match_rescheduled INTEGER NOT NULL DEFAULT 0,
    revision              INTEGER NOT NULL DEFAULT 1,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY (owner_space_id, academic_year, term_code, exam_type_id)
);

CREATE TABLE exam_items (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    exam_type_id   TEXT NOT NULL DEFAULT '',
    exam_id        TEXT NOT NULL,
    course_name    TEXT NOT NULL,
    exam_name      TEXT NOT NULL,
    starts_at      TEXT,
    ends_at        TEXT,
    location       TEXT,
    campus         TEXT,
    exam_method    TEXT,
    retake_flag    TEXT,
    course_code    TEXT,
    teaching_class TEXT,
    college        TEXT,
    note           TEXT,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    exam_number    TEXT,
    PRIMARY KEY (owner_space_id, academic_year, term_code, exam_type_id, exam_id),
    FOREIGN KEY (owner_space_id, academic_year, term_code, exam_type_id)
        REFERENCES exam_terms(owner_space_id, academic_year, term_code, exam_type_id)
        ON DELETE CASCADE
);

CREATE TABLE task_sync_meta (
    owner_space_id      TEXT NOT NULL DEFAULT 'local',
    sync_scope          TEXT NOT NULL CHECK (sync_scope = 'full'),
    origin              TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica')),
    cache_generate_time TEXT,
    last_synced_at      TEXT,
    failed_courses      INTEGER,
    sync_warning        TEXT,
    PRIMARY KEY (owner_space_id, sync_scope)
);

-- 洁净待办表：不含 action_url（已物理剥离至 Layer A task_local_actions）
CREATE TABLE task_items (
    owner_space_id  TEXT NOT NULL DEFAULT 'local',
    sync_scope      TEXT NOT NULL CHECK (sync_scope = 'full'),
    origin          TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'cloud_replica')),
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
    status          TEXT NOT NULL,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_space_id, sync_scope, task_id)
);

CREATE TABLE task_ignored_tasks (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    task_id        TEXT NOT NULL,
    aggregate_id   INTEGER,
    title          TEXT NOT NULL,
    course_name    TEXT,
    course_id      TEXT,
    event_type     TEXT,
    due_at         TEXT,
    ignored_at     TEXT NOT NULL,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_space_id, task_id)
);

CREATE TABLE task_ignored_courses (
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    course_key     TEXT NOT NULL,
    course_id      TEXT,
    course_name    TEXT NOT NULL,
    ignored_at     TEXT NOT NULL,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_space_id, course_key)
);

CREATE TABLE countdown_items (
    id                TEXT PRIMARY KEY,
    owner_space_id    TEXT NOT NULL DEFAULT 'local',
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
    updated_at        TEXT NOT NULL,
    revision          INTEGER NOT NULL DEFAULT 1,
    deleted_at        TEXT
);

-- 题库主表（已删除历史冗余列 course_name，引入软删除、版本与官方题库来源元数据字段）
CREATE TABLE qb_banks (
    id                        TEXT PRIMARY KEY,
    owner_space_id            TEXT NOT NULL DEFAULT 'local',
    name                      TEXT NOT NULL,
    description               TEXT,
    target_exam_date          TEXT,
    shuffle_options_default   INTEGER NOT NULL DEFAULT 0,
    wrong_auto_resolve_streak INTEGER NOT NULL DEFAULT 2,
    daily_new_limit           INTEGER NOT NULL DEFAULT 20,
    daily_plan_mode           TEXT NOT NULL DEFAULT 'auto' CHECK (daily_plan_mode IN ('auto', 'custom')),
    exam_finish_buffer_days   INTEGER NOT NULL DEFAULT 1,
    official_item_id          TEXT,
    official_version          INTEGER,
    official_content_sha256   TEXT,
    created_at                TEXT NOT NULL,
    updated_at                TEXT NOT NULL,
    revision                  INTEGER NOT NULL DEFAULT 1,
    deleted_at                TEXT
);

CREATE TABLE qb_questions (
    id               TEXT PRIMARY KEY,
    owner_space_id   TEXT NOT NULL DEFAULT 'local',
    bank_id          TEXT NOT NULL REFERENCES qb_banks(id) ON DELETE CASCADE,
    grading_revision INTEGER NOT NULL DEFAULT 1,
    question_type    TEXT NOT NULL CHECK (question_type IN (
        'single_choice', 'multiple_choice', 'true_false',
        'fill_blank', 'open_ended'
    )),
    type_label       TEXT NOT NULL DEFAULT '',
    chapter          TEXT NOT NULL DEFAULT '',
    section          TEXT NOT NULL DEFAULT '',
    order_in_bank    INTEGER NOT NULL DEFAULT 0,
    stem             TEXT NOT NULL,
    options_json     TEXT,
    answer_json      TEXT NOT NULL,
    explanation      TEXT,
    user_note        TEXT,
    media_json       TEXT,
    fingerprint      TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    revision         INTEGER NOT NULL DEFAULT 1,
    deleted_at       TEXT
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

-- 题库考试关联表（彻底移除 account_key）
CREATE TABLE qb_bank_exam_links (
    bank_id        TEXT PRIMARY KEY REFERENCES qb_banks(id) ON DELETE CASCADE,
    owner_space_id TEXT NOT NULL DEFAULT 'local',
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    exam_type_id   TEXT NOT NULL,
    exam_id        TEXT NOT NULL,
    exam_number    TEXT,
    course_name    TEXT NOT NULL,
    course_code    TEXT,
    exam_name      TEXT NOT NULL,
    teaching_class TEXT,
    retake_flag    TEXT,
    starts_at      TEXT NOT NULL,
    ends_at        TEXT NOT NULL,
    confirmed_at   TEXT NOT NULL,
    needs_review   INTEGER NOT NULL DEFAULT 0
);

-- 不可变追加式学习事件表（无级联删题外键，彻底避免删题丢失历史学习资产）
CREATE TABLE qb_learning_events (
    event_id        TEXT PRIMARY KEY,
    owner_space_id  TEXT NOT NULL DEFAULT 'local',
    device_id       TEXT NOT NULL,
    bank_id         TEXT NOT NULL,
    question_id     TEXT NOT NULL,
    event_type      TEXT NOT NULL CHECK (event_type IN (
        'answer', 'revoke', 'favorite_set', 'wrong_dismiss', 'bank_progress_reset'
    )),
    target_event_id TEXT,
    source_mode     TEXT,
    rating          INTEGER,
    result          TEXT CHECK (result IS NULL OR result IN ('correct', 'wrong', 'unknown', 'partial')),
    bool_value      INTEGER,
    occurred_at     TEXT NOT NULL,
    synced_batch_id TEXT
);

CREATE TABLE qb_question_states (
    question_id          TEXT PRIMARY KEY,
    owner_space_id       TEXT NOT NULL DEFAULT 'local',
    bank_id              TEXT NOT NULL,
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
    wrong_reason         TEXT CHECK (wrong_reason IS NULL OR wrong_reason IN ('wrong', 'unknown'))
);

CREATE TABLE qb_exam_sessions (
    id               TEXT PRIMARY KEY,
    owner_space_id   TEXT NOT NULL DEFAULT 'local',
    bank_id          TEXT NOT NULL,
    title            TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    total_score      REAL NOT NULL,
    earned_score     REAL,
    config_json      TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('in_progress', 'pending_self_grade', 'completed')),
    started_at       TEXT NOT NULL,
    submitted_at     TEXT,
    elapsed_seconds  INTEGER NOT NULL DEFAULT 0,
    writer_device_id TEXT,
    revision         INTEGER NOT NULL DEFAULT 1,
    updated_at       TEXT NOT NULL DEFAULT '',
    deleted_at       TEXT
);

CREATE TABLE qb_exam_items (
    exam_id          TEXT NOT NULL REFERENCES qb_exam_sessions(id) ON DELETE CASCADE,
    question_id      TEXT NOT NULL,
    item_order       INTEGER NOT NULL,
    max_score        REAL NOT NULL,
    user_answer_json TEXT,
    is_flagged       INTEGER NOT NULL DEFAULT 0,
    is_correct       INTEGER,
    earned_score     REAL,
    grading_revision INTEGER NOT NULL,
    question_type    TEXT NOT NULL,
    chapter          TEXT NOT NULL,
    section          TEXT NOT NULL,
    order_in_bank    INTEGER NOT NULL,
    stem             TEXT NOT NULL,
    options_json     TEXT,
    answer_json      TEXT NOT NULL,
    explanation      TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    type_label       TEXT NOT NULL,
    PRIMARY KEY (exam_id, question_id)
);

-- -----------------------------------------------------------------------------
-- 索引
-- -----------------------------------------------------------------------------

CREATE INDEX idx_local_fetch_logs_time
    ON local_fetch_logs(created_at DESC, id DESC);

CREATE INDEX idx_sync_outbox_space_status
    ON sync_outbox(owner_space_id, lane, status, created_at ASC);

CREATE INDEX idx_sync_conflicts_space_status
    ON sync_conflicts(owner_space_id, status, created_at DESC);

CREATE INDEX idx_schedule_courses_lookup
    ON schedule_courses(owner_space_id, academic_year, term_code, source, weekday, start_section);

CREATE INDEX idx_exam_items_starts_at
    ON exam_items(owner_space_id, starts_at);

CREATE INDEX idx_electricity_usage_date
    ON electricity_usage_records(date DESC, sort_order ASC);

CREATE INDEX idx_electricity_recharge_ts
    ON electricity_recharge_records(timestamp DESC, sort_order ASC);

CREATE INDEX idx_task_items_scope_due
    ON task_items(owner_space_id, sync_scope, status, due_at);

CREATE INDEX idx_task_items_course
    ON task_items(owner_space_id, course_id);

CREATE INDEX idx_library_seats_zone_status
    ON library_seats(zone, status);

CREATE INDEX idx_library_seats_lookup
    ON library_seats(zone, subarea, seat_number);

-- 软删除感知的部分唯一索引：删题后再次导入同题干不会触发唯一约束冲突
CREATE UNIQUE INDEX idx_qb_questions_bank_fp
    ON qb_questions(owner_space_id, bank_id, fingerprint)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_qb_questions_bank_order
    ON qb_questions(owner_space_id, bank_id, order_in_bank)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_qb_questions_filter
    ON qb_questions(owner_space_id, bank_id, question_type, type_label, chapter, section)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_qb_learning_events_space_time
    ON qb_learning_events(owner_space_id, occurred_at ASC, event_id ASC);

CREATE INDEX idx_qb_learning_events_unsynced
    ON qb_learning_events(owner_space_id, synced_batch_id)
    WHERE synced_batch_id IS NULL;

CREATE INDEX idx_qb_learning_events_question
    ON qb_learning_events(owner_space_id, bank_id, question_id, occurred_at ASC);

CREATE INDEX idx_qb_states_due ON qb_question_states(owner_space_id, bank_id, srs_due_at);
CREATE INDEX idx_qb_states_wrong ON qb_question_states(owner_space_id, bank_id, is_wrong);
CREATE INDEX idx_qb_states_fav ON qb_question_states(owner_space_id, bank_id, is_favorite);

CREATE INDEX idx_qb_practice_bank_mode
    ON qb_practice_sessions(owner_space_id, bank_id, mode, status, updated_at DESC);

CREATE INDEX idx_qb_practice_active ON qb_practice_sessions(owner_space_id, bank_id, mode, study_day)
    WHERE status = 'active';

CREATE INDEX idx_qb_exam_bank_time
    ON qb_exam_sessions(owner_space_id, bank_id, started_at DESC);

CREATE UNIQUE INDEX idx_qb_exam_items_order ON qb_exam_items(exam_id, item_order);

CREATE INDEX idx_qb_logs_bank_time
    ON qb_review_logs(owner_space_id, bank_id, answered_at DESC);

CREATE INDEX idx_qb_logs_question_id
    ON qb_review_logs(owner_space_id, question_id, id DESC);

CREATE INDEX idx_qb_review_logs_question_time
    ON qb_review_logs(owner_space_id, bank_id, question_id, answered_at);

CREATE INDEX idx_qb_practice_slot_position ON qb_practice_slots(session_id, position);
CREATE INDEX idx_qb_practice_slot_question ON qb_practice_slots(question_id);

CREATE INDEX idx_countdown_items_pin_date
    ON countdown_items(owner_space_id, is_pinned DESC, target_date ASC)
    WHERE deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- 触发器（软删除感知 FTS5 + 判分版本递增）
-- -----------------------------------------------------------------------------

CREATE TRIGGER trg_qb_questions_ai AFTER INSERT ON qb_questions
WHEN new.deleted_at IS NULL
BEGIN
    INSERT INTO qb_questions_fts(rowid, stem, options_json, explanation, user_note)
    VALUES (
        new.rowid,
        new.stem,
        COALESCE(new.options_json, ''),
        COALESCE(new.explanation, ''),
        COALESCE(new.user_note, '')
    );
END;

CREATE TRIGGER trg_qb_questions_ad AFTER DELETE ON qb_questions
WHEN old.deleted_at IS NULL
BEGIN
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

CREATE TRIGGER trg_qb_questions_au_active AFTER UPDATE OF stem, options_json, explanation, user_note, deleted_at ON qb_questions
WHEN old.deleted_at IS NULL AND new.deleted_at IS NULL
BEGIN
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

CREATE TRIGGER trg_qb_questions_au_soft_delete AFTER UPDATE OF deleted_at ON qb_questions
WHEN old.deleted_at IS NULL AND new.deleted_at IS NOT NULL
BEGIN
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

CREATE TRIGGER trg_qb_questions_au_restore AFTER UPDATE OF deleted_at ON qb_questions
WHEN old.deleted_at IS NOT NULL AND new.deleted_at IS NULL
BEGIN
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
