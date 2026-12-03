/**
 * MasarX · مسار اكس — نظام طلبات المستلزمات
 *
 * كل استدعاءات الواجهة تمر عبر دالة واحدة `api(token, fn, args)` (أو doPost عند
 * الاستضافة الخارجية). الدوال الداخلية تنتهي بـ "_" حتى لا يمكن استدعاؤها
 * مباشرة من المتصفح عبر google.script.run.
 *
 * الأعمدة تُقرأ بالاسم (وليس بالترتيب)، وأي عمود/تبويب ناقص يُنشأ تلقائياً،
 * لذلك يعمل الملف مع الشيت القديم بدون فقدان بيانات.
 */

const TZ = 'Asia/Riyadh';
const SESSION_TTL = 6 * 60 * 60;        // أقصى مدة يسمح بها CacheService
const LOGIN_MAX_FAILS = 8;
const LOGIN_LOCK_SECONDS = 3 * 60;
const DUP_WINDOW_SECONDS = 120;

const SCHEMA = {
  // Department للمستخدم: تموين أسنان / تموين جلدية (فارغ = كل الأقسام)
  // Branch للمستخدم الإداري (مدير فرع): يرى بيانات فرعه فقط (فارغ = كل الفروع)
  Users:        ['Name', 'Password', 'Role', 'Clinic', 'Email', 'PasswordChangedAt', 'DoctorName', 'Department', 'Branch', 'PriceView'],
  Roles:        ['RoleName', 'Screen', 'Permissions'],
  Clinics:      ['ClinicName', 'Branch', 'Type'],
  // Specialty: Dentistry / Derma · LoginName: اسم دخول حساب الطبيب (للاطلاع؛ الربط الفعلي في Users.DoctorName)
  // ChargeTypes (تحدده المالية): ما يُحسب على الطبيب من طلباته — مستهلك / ماتيريال / فارغ = الاثنين
  // Branches: الفروع التي يعمل بها الطبيب (فارغ = فروع عياداته) — الحد الشهري/الطارئ لكل فرع على حدة
  Doctors:      ['DoctorName', 'Clinic', 'NurseName', 'Subspecialty', 'Billing', 'Specialty', 'LoginName', 'ChargeTypes', 'Branches'],
  // Ownership: مستهلك (افتراضي) أو عهدة (على حساب الشركة) · Serialized: نعم للأدوات ذات الرقم التسلسلي (الهاندبيس…)
  // Department: أسنان / جلدية (فارغ = مشترك يظهر للقسمين) · ItemType: مستهلك أو ماتيريال (Category يبقى لتصنيف الصنف)
  ItemsCatalog: ['ItemName', 'CommercialName', 'Category', 'Price', 'Ownership', 'Serialized', 'Department', 'ItemType',
                 'AliasOf', 'FreeStatus', 'FreeBy', 'FreeAt', 'FreeNote',
                 'Exempt', 'MonthlyLimit', 'MinQty'], // MinQty: أقل كمية تُطلب من الصنف في الطلب الواحد (0 أو فارغ = 1) // MonthlyLimit: أقصى كمية للصنف في الطلبات الشهرية لكل طبيب في الشهر (0 أو فارغ = مفتوح) · Exempt = نعم: مستهلك مستثنى — يُطلب كطارئ أكثر من مرة دون أن يُحسب من حد الطوارئ · الصنف الحر: مراجعة التموين، والاسم البديل (AliasOf) لصنف موجود
  Requests:     ['RequestID', 'Date', 'Clinic', 'Doctor', 'Nurse', 'Type', 'Status',
                 'SubmittedAt', 'SentAt', 'ReceivedAt', 'ReceiverName', 'SignatureURL',
                 'PrepAt', 'VendorWaitAt', 'VendorReceivedAt', 'ReviewAt', 'ReviewedAt',
                 'RejectionReason', 'ReceiptURL', 'Branch', 'ApprovedAt', 'ClientKey', 'Department', 'Backdated',
                 'CancelReason', 'CancelledAt', 'CancelledBy', 'Approver',
                 'Exempt', 'Flow', 'DuplicateOf', 'TransferredFrom', 'TransferredAt', 'TransferredBy'], // Transferred*: نُقل من حساب (ممرضة غادرت) لحساب يكمّله // DuplicateOf: أُلغي لأنه مكرر والمتبقي يُرسل من هذا الطلب · Flow: مسار الطلب كما كان وقت رفعه (من «مسارات الطلبات») · Exempt = نعم: طارئ كل أصنافه «مستهلك مستثنى» — لا يُحسب من حد الطوارئ // Approver: «مدير الفرع» لطلبات الهاوس كيبر (فارغ = الطبيب)
  // ItemStatus: حالة الصنف داخل الطلبية (قيد التجهيز / بانتظار المندوب / استلم المندوب) قبل إرساله
  RequestItems: ['RequestID', 'ItemName', 'RequestedQty', 'ApprovedQty', 'ReceivedQty', 'DispatchedAt', 'DispatchBatch', 'ItemStatus', 'ItemStatusAt', 'ItemStatusBy',
                 'SubstituteOf', 'SubStatus', 'SubNote', 'SubBy', 'SubAt', // البديل: سطر جديد يشير لاسم الصنف الأصلي
                 'RejectNote', 'RejectBy', 'RejectAt', 'RejectQty', 'ReturnID', 'OriginalBatch', 'LinkedRequest',
                 'UnitPrice'], // سعر الوحدة مثبّت لحظة الاستلام: حسبة الطبيب لا تتغير لو تغيّر سعر الكتالوج بعده // رفض التموين لصنف: السبب يظهر للطبيب والممرضة، والكمية الأصلية للتراجع
  // سجل التراجعات: كل تراجع عن خطوة (شحنة أُرسلت بالغلط، حالة طلب، حالة صنف) مع السبب والوقت — تراه الجودة والإدارة
  Reversals:    ['Timestamp', 'RequestID', 'User', 'Role', 'Scope', 'From', 'To', 'Reason', 'Details'],
  StageAlerts:  ['Timestamp', 'RequestID', 'Stage', 'Owner', 'Hours', 'Target'], // تنبيه تأخر مرحلة أُرسل (مرة واحدة لكل طلب ومرحلة)
  // منصة استبيان التمريض: نسخة من كل بلاغ (طلب/شحنة، عهدة) + ما يُرفع من الاستبيان نفسه (لا يذهب للتموين)
  NurseIssues:  ['IssueID', 'Timestamp', 'Source', 'SourceID', 'RequestID', 'Author', 'Role', 'Clinic', 'Branch', 'Type', 'Message', 'Status', 'StatusNote', 'UpdatedAt', 'UpdatedBy'],
  // الطلبات الخارجية (للمورد/المندوب): رأس الطلبية + أصنافها، ونسخة طلب عرض السعر كما صُدّر وقتها
  ExtOrders:    ['OrderID', 'CreatedAt', 'CreatedBy', 'Supplier', 'Contact', 'Notes', 'Status', 'SentAt', 'SentBy', 'ExpectedAt', 'ArrivedAt', 'ArrivedBy',
                 'RfqAt', 'RfqSnapshot', 'RemindedOn', 'UpdatedAt'],
  ExtOrderItems: ['OrderID', 'RequestID', 'ItemName', 'Qty', 'Note'],
  // طلبات حذفها الأدمن كاملة: نسخة كاملة (Snapshot) لكل سطورها — للتدقيق وللاسترجاع
  DeletedRequests: ['Timestamp', 'RequestID', 'User', 'Reason', 'Clinic', 'Doctor', 'Nurse', 'Status', 'Total', 'Snapshot', 'RestoredAt', 'RestoredBy'],
  // كل سطر = كمية صنف واحد داخل شحنة واحدة (يسمح بإرسال جزء من كمية الصنف)
  ShipmentItems: ['RequestID', 'Batch', 'ItemName', 'Qty', 'DispatchedAt', 'DispatchedBy', 'ReceivedQty', 'RejectReason', 'RejectPhoto', 'ShortQty', 'FollowOf'], // ShortQty: نقص معتمد يُعاد إرساله · FollowOf: شحنة تابعة لنقص الشحنة رقم
  ReceiptIssues: ['IssueID', 'ClientKey', 'RequestID', 'Batch', 'ItemName', 'Stage', 'Kind', 'SentQty', 'SignedQty', 'ActualQty', 'ShortQty', 'UnitPrice', 'Value', 'Note', 'Photo', 'CreatedAt', 'CreatedBy', 'DispatchedBy', 'Status', 'DecidedAt', 'DecidedBy', 'DecisionNote', 'FinanceAt', 'FinanceBy', 'FinanceNote'], // رفض الممرضة لصنف عند الاستلام (السبب + صورة)
  RequestReturns: ['ReturnID','ClientKey','RequestID','ItemName','Qty','Batch','Reason','CreatedAt','CreatedBy','ReturnDate','Backdated','Status','ReceivedAt','ReceivedBy','Note','Kind','Photo','Source'],
  Shipments:    ['RequestID', 'Batch', 'ReceivedAt', 'ReceiverName', 'ReceivedBy', 'SignatureURL', 'SignatureFileID', 'ReceiptURL'],
  ItemNotes:    ['Timestamp', 'RequestID', 'ItemName', 'Author', 'Role', 'Note'],
  Log:          ['Timestamp', 'RequestID', 'Action', 'User'],
  Comments:     ['Timestamp', 'RequestID', 'Author', 'Role', 'Message'],
  Notices:      ['Timestamp', 'FromRole', 'FromName', 'ToRole', 'Message'],
  Complaints:   ['ComplaintID', 'Timestamp', 'RequestID', 'Author', 'Role', 'Type', 'Message',
                 'Resolved', 'ResolvedBy', 'ResolvedAt', 'ResolveNote', // ResolveNote: ملاحظة الإغلاق (ماذا تم)
                 // معالجة التموين: Progress = «جاري المعالجة» ثم «تمت المعالجة» مع رد التموين — الجودة لا تغلق قبلها
                 'Progress', 'ProcReply', 'ProcBy', 'ProcAt', 'DoneAt'],
  // المعمل: المعامل وأنواع الأعمال تُعبّأ يدوياً؛ الإرساليات وأسطرها وملاحظاتها تُنشأ من النظام
  Labs:         ['LabName', 'Type', 'Email', 'Phone', 'Active', 'TurnaroundDays'],
  LabWorkTypes: ['WorkType'],
  LabMaterials: ['Material'],
  // إعدادات عامة قابلة للتعديل من الشيت (مثل LabTurnaroundDays = أيام تنفيذ المعمل الافتراضية)
  Settings:     ['Key', 'Value', 'Notes'],
  // إشعارات الجوال (Render فقط): سطر لكل جهاز فعّل الإشعارات — الرابط فريد، والجهاز يتبع آخر من سجّل دخوله منه
  PushSubs:     ['Endpoint', 'User', 'Keys', 'CreatedAt', 'UA'],
  // الاستبيان: الأسئلة تُعدَّل من الشيت (Type: stars = 1–5 · nps = 0–10 · text) — والإجابات سطر لكل سؤال
  SurveyQuestions: ['QID', 'Question', 'QuestionEn', 'Type', 'Section', 'Required', 'Active', 'Order'],
  SurveyResponses: ['Timestamp', 'Cycle', 'User', 'Doctor', 'Branch', 'QID', 'Question', 'Score', 'Answer'],
  LabCases:     ['CaseID', 'Date', 'Nurse', 'Doctor', 'Clinic', 'Branch', 'Patient', 'FileNo', 'NeededBy', 'Urgent',
                 'RedoOf', 'RedoReason', 'RedoNote', 'Attachments', 'ClientKey', 'ScanDate', 'Notes', 'Source', 'IteroNo'],
  LabItems:     ['ItemID', 'CaseID', 'Lab', 'LabType', 'WorkType', 'Details', 'Status', 'ReceivedAt', 'StartedAt',
                 'ExternalLab', 'ExternalAt', 'ExpectedAt', 'ReadyAt', 'SentAt', 'DeliveredAt', 'Cost', 'RedoOfItem', 'RedoReason', 'UpdatedBy',
                 'Material', 'PatientAt', 'Attachments'],
  LabNotes:     ['Timestamp', 'CaseID', 'ItemID', 'Author', 'Role', 'Message'],
  // عُهدة العيادة: المعيار لكل عيادة، القطع المصروفة (بالرقم التسلسلي)، وبلاغات الأدوات
  // البوكسات: بوكس ثابت لكل طبيب (أو عيادة لمستهلكات العيادة) عليه QR برمز سري؛ وسجل كل حركة بالصورة
  Boxes:        ['BoxID', 'Owner', 'Branch', 'Token', 'Location', 'Status', 'Loads', 'Destination', 'LoadedAt', 'UpdatedAt', 'UpdatedBy', 'Photo', 'Notes', 'Driver', 'PickedBy', 'PickedAt'],
  BoxMoves:     ['Timestamp', 'BoxID', 'Owner', 'From', 'To', 'Action', 'By', 'Photo', 'RequestID', 'Batch', 'ClientKey', 'Driver', 'Spot', 'Note'], // Note: سبب إعادة الإسناد · Driver: السواق المسند للشحنة · Spot: مكان التسليم بالضبط
  ClinicStandards: ['Clinic', 'Item', 'StandardQty', 'UpdatedBy', 'UpdatedAt'],
  // Doctor: الطبيب المصروفة عليه العهدة (فارغ = على العيادة) · RequestID: «REQ-…#الشحنة» إن صُرفت من طلب طبيب
  Assets:       ['AssetID', 'Item', 'Serial', 'Clinic', 'Branch', 'Qty', 'Status', 'IssuedAt', 'IssuedBy', 'Cost', 'TicketID', 'Notes', 'UpdatedAt', 'UpdatedBy', 'Doctor', 'RequestID'],
  AssetTickets: ['TicketID', 'Date', 'AssetID', 'Item', 'Serial', 'Clinic', 'Branch', 'Nurse', 'Problem', 'Description', 'Photo', 'Status',
                 'ReceivedAt', 'ReceivedBy', 'InspectPhoto', 'InspectNote', 'Decision', 'DecidedAt', 'RepairVendor', 'RepairCost', 'LossValue',
                 'ReturnedAt', 'ReplacementAssetID', 'ClosedAt', 'UpdatedBy', 'ClientKey'],
  // بلاغات الفرع (صيانة) وطلبات الفرع: يرفعها مدير الفرع، وينفذها دور «صيانة»، ويؤكد مدير الفرع الإصلاح ليُغلق
  // مهام قسم الصيانة والتشغيل (منقولة من شيت القسم): الصيانة تضيف وتحدّث، والإدارة ومدير الفرع يتابعون
  MaintTasks: ['TaskID', 'Title', 'Branch', 'Category', 'Location', 'Priority', 'Status', 'Progress', 'Notes', 'StopReason', 'StartDate', 'DoneDate', 'DueDate',
               'TicketID', 'CreatedAt', 'CreatedBy', 'UpdatedAt', 'UpdatedBy', 'Cost', 'CostShared', 'Source', 'CostNote'], // CostShared = نعم: «تستوجب مالية» — المالية والأدمن يرونها بقيمتها المُدخلة يدوياً · CostNote: بيان المبلغ · Source: الإدارة التنفيذية / الصيانة
  MaintTaskLog: ['Timestamp', 'TaskID', 'Action', 'Title', 'Branch', 'Details', 'Note', 'User'],
  BranchTickets: ['TicketID', 'Kind', 'Branch', 'Area', 'Clinic', 'Spot', 'Category', 'Priority', 'Stops', 'Description', 'Photos', 'Status',
                  'CreatedAt', 'CreatedBy', 'ApprovedAt', 'ApprovedBy', 'RejectNote', 'ReceivedAt', 'ReceivedBy', 'StartedAt', 'WaitNote',
                  'FixedAt', 'FixedBy', 'FixNote', 'FixPhoto', 'Vendor', 'Cost', 'CostType', 'ConfirmedAt', 'ConfirmedBy', 'ReopenCount', 'History', 'UpdatedAt', 'UpdatedBy', 'ClientKey', 'Item', 'Qty']
};

const ST = {
  NEW: 'جديد', PREP: 'قيد التجهيز', VENDOR_WAIT: 'بانتظار المندوب', VENDOR_RECV: 'استلم المندوب',
  REVIEW: 'مراجعة الطبيب', APPROVED: 'معتمد من الطبيب', REJECTED: 'مرفوض',
  SENT: 'تم الإرسال', RECEIVED: 'تم الاستلام', CANCELLED: 'ملغي'
};
/** مستهلكات المعمل: يرفعها مسؤول المعمل بلا طبيب ولا اعتماد، وتُسلَّم يداً بيد (المعمل بجانب التموين) — لا بوكس ولا توقيع */
const LAB_SUPPLY_ = 'مستهلكات المعمل';
function isLabSupply_(req) { return str_(req && (req.clinic !== undefined ? req.clinic : req.Clinic)) === LAB_SUPPLY_; }
/** طلب منتهٍ بلا استلام (مرفوض أو ملغي): لا يُحسب متأخراً ولا يدخل القيمة */
function isOff_(s) { return s === ST.REJECTED || s === ST.CANCELLED; }

/*
 * التسلسل: رفع الطلب ← مراجعة الطبيب واعتماده ← التجهيز (← المندوب اختياري) ← الإرسال للفرع ← الاستلام بالتوقيع.
 * طبيب بدون حساب في النظام: يذهب الطلب للتموين مباشرة بحالة «جديد».
 * الرفض يعيد الطلب للممرضة مع السبب لتعيد إرساله للطبيب.
 */
const TRANSITIONS = {};
// إرسال (أو إعادة إرسال) للطبيب: طلب جديد/مرفوض، أو طلب قديم جُهّز قبل اعتماده (المسار السابق)
TRANSITIONS[ST.REVIEW]      = { from: [ST.NEW, ST.REJECTED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV], stamp: 'ReviewAt' };
TRANSITIONS[ST.PREP]        = { from: [ST.APPROVED, ST.NEW], stamp: 'PrepAt' };
TRANSITIONS[ST.VENDOR_WAIT] = { from: [ST.PREP], stamp: 'VendorWaitAt' };
TRANSITIONS[ST.VENDOR_RECV] = { from: [ST.VENDOR_WAIT], stamp: 'VendorReceivedAt' };
TRANSITIONS[ST.SENT]        = { from: [ST.APPROVED, ST.PREP, ST.VENDOR_RECV], stamp: 'SentAt' };
// حالات يمكن فيها إرسال أصناف (بعد الاعتماد)
const DISPATCHABLE = [ST.APPROVED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV];
/* مستهلك بديل يقترحه التموين لصنف غير متوفر بعد اعتماد الطبيب: لا يُرسل حتى يوافق الطبيب */
const SUB_ST = { PENDING: 'بانتظار الطبيب', OK: 'معتمد', NO: 'مرفوض' };

const REQUEST_TYPES = ['شهري', 'طارئ'];
const SCREENS = ['nurse', 'procurement', 'doctor', 'lab', 'quality', 'executive', 'finance', 'dashboard', 'branch', 'admin', 'housekeeper', 'maintenance', 'driver'];
/** شاشات الإدارة: ما يظهر فيها تحدده صلاحيات الدور (Permissions في تبويب Roles) */
const MGMT_SCREENS = ['quality', 'executive', 'finance', 'dashboard', 'branch', 'admin'];
const DEFAULT_ROLES = [
  ['ممرضة', 'nurse'], ['تموين', 'procurement'], ['طبيب', 'doctor'],
  ['جودة', 'quality'], ['جوده', 'quality'], ['مالية', 'finance'], ['تنفيذي', 'executive'], ['أدمن', 'admin'], ['المعمل', 'lab'], ['مدير فرع', 'branch'], ['هاوس كيبر', 'housekeeper'], ['صيانة', 'maintenance'], ['نقل', 'driver'],
  // نفس آلية الهاوس كيبر (طلب لفرعه بموافقة مدير الفرع): مسؤول التعقيم ومسؤول الأشعة
  ['مسؤول التعقيم', 'housekeeper'], ['مسؤول الأشعة', 'housekeeper']
];
/**
 * الصلاحيات القابلة للتحديد لكل دور إداري. الأدمن له كل شيء دائماً.
 * overview: نظرة عامة · reports: التقارير والإحصائيات · complaints: عرض البلاغات · complaints_close: إغلاقها
 * notices: إرسال التنبيهات · monitor: متابعة التموين والمواعيد · finance: شاشة المالية
 * prices_edit: تعديل أسعار الكتالوج · users: المستخدمون والأدوار
 */
const PERMS = ['overview', 'reports', 'complaints', 'complaints_close', 'notices', 'monitor', 'finance', 'prices_edit', 'lab_view', 'assets', 'users', 'doctors_live', 'surveys', 'doctor_prices', 'boxes', 'order_rules', 'maint', 'receipt_audit', 'governance'];
/** صلاحيات تُمنح لأي دور (حتى الأدوار التشغيلية مثل التموين): receipt_audit = تنبيهات مشاكل الاستلام المؤثرة على الحسبة + تبويب «طلبات فيها مشكلة» */
const GRANTABLE_ALL_ = ['receipt_audit'];
const DEFAULT_PERMS = {
  admin: PERMS,
  executive: ['overview', 'reports', 'complaints', 'complaints_close', 'notices', 'monitor', 'lab_view', 'assets', 'doctors_live', 'surveys', 'doctor_prices', 'boxes', 'order_rules', 'maint', 'receipt_audit'],
  quality: ['overview', 'reports', 'complaints', 'complaints_close', 'notices', 'monitor', 'lab_view', 'assets', 'doctors_live', 'surveys', 'doctor_prices', 'order_rules', 'maint', 'governance'],
  finance: ['finance', 'prices_edit', 'reports', 'monitor', 'assets', 'doctor_prices', 'order_rules', 'maint', 'receipt_audit'],
  dashboard: ['overview', 'reports', 'complaints', 'notices'],
  // مدير الفرع: مشاهدة فرعه + تقاريره ومؤشراته + التنبيه والشكاوى (بدون اعتماد أو إرسال)
  branch: ['overview', 'reports', 'complaints', 'monitor', 'lab_view', 'assets', 'boxes']
};
/* الطلب الشهري يُرفع من يوم 15 إلى 20، ويجب أن يُستلم قبل يوم 1 من الشهر التالي؛ الطارئ: الهدف ساعتان والحد الأقصى 48 ساعة (زمن التموين) */
const MONTHLY_WINDOW = [15, 20];
const EMERGENCY_DUE_HOURS = 48;   // الحد الأقصى لإرسال الطارئ: عليه يُقيَّم التموين
const EMERGENCY_FAST_HOURS = 2;    // الهدف السريع للطارئ
const AT_RISK_DAYS = 5;
const NOTICE_TARGET_BY_SCREEN = { nurse: 'ممرضة', procurement: 'تموين', doctor: 'طبيب' };
const COMPLAINT_TYPES = ['تأخير', 'نقص', 'زيادة', 'أخرى'];

/* =====================================================================
 *  الإعداد لأول مرة
 * ===================================================================== */

/**
 * شغّل هذه الدالة مرة واحدة من محرر Apps Script. آمنة للتشغيل أكثر من مرة:
 * تضيف التبويبات/الأعمدة الناقصة فقط ولا تمسح أي بيانات.
 */
/* =====================================================================
 *  التجهيز التلقائي بعد النشر (مرة واحدة لكل إصدار) — بلا أي خطوة يدوية:
 *  تبويبات الإعداد (Settings / LabMaterials)، قائمة العيادات المعتمدة، المشغّلات (النسخ الليلي + onChange)
 * ===================================================================== */
const SETUP_VERSION_ = '2026-11-setup-v16';
function autoSetup_() {
  try {
    const cache = CacheService.getScriptCache();
    if (preGet_('setup:ok') === SETUP_VERSION_) return;
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty('setup:done') !== SETUP_VERSION_) {
      const lock = LockService.getScriptLock();
      if (!lock.tryLock(5000)) return; // يُعاد في الاستدعاء التالي
      try {
        if (props.getProperty('setup:done') !== SETUP_VERSION_) {
          const res = runSetupSteps_(false);
          if (res.ok) props.setProperty('setup:done', SETUP_VERSION_);
          else { cache.put('setup:ok', SETUP_VERSION_, 1800); return; } // فشل خطوة: نعيد المحاولة بعد 30 دقيقة (والأدمن يرى السبب)
        }
      } finally { lock.releaseLock(); }
    }
    cache.put('setup:ok', SETUP_VERSION_, 21600);
  } catch (e) { console.error('autoSetup_', e); } // التجهيز لا يمنع النظام من العمل أبداً
}

/** خطوات التجهيز — كل خطوة مستقلة (فشل واحدة لا يوقف البقية)، والنتيجة تُحفظ ليراها الأدمن */
function runSetupSteps_(force) {
  const steps = [
    ['lab', 'إعدادات المعمل (Settings / LabMaterials)', seedLabSetup_],
    ['clinics', 'قائمة العيادات المعتمدة', function () { migrateClinics_(force); }],
    ['triage', 'غرفة الفرز لكل فرع (مستهلكات عيادة)', ensureTriageRooms_],
    ['unayzah', 'عيادات الأسنان في عنيزة (حتى 10)', ensureUnayzahClinics_],
    ['doctor_prices', 'صلاحية منح الأسعار للأطباء (التنفيذي والجودة والمالية)', function () { grantPerm_('doctor_prices', ['executive', 'quality', 'finance']); }],
    ['survey', 'استبيان الأطباء (الأسئلة + صلاحية النتائج للجودة والتنفيذي)', function () { seedSurvey_(); grantPerm_('surveys', ['executive', 'quality']); }],
    ['perms', 'صلاحية العهدة للإدارة والجودة والمالية', function () { grantPerm_('assets', ['executive', 'quality', 'finance']); }],
    ['receipt_audit', 'تنبيهات مشاكل الاستلام المؤثرة على الحسبة (المالية والتنفيذي وقسم الجودة — بدون أخصائية الجودة)', grantReceiptAudit_],
    ['governance', 'الحوكمة والمراقبة للجودة (والأدمن دائماً)', function () { grantPerm_('governance', ['quality']); }],
    ['doctors_live', 'صفحة «الأطباء — مباشر» للجودة والتنفيذي', function () { grantPerm_('doctors_live', ['executive', 'quality']); }],
    ['boxes_view', 'تبويب البوكسات (اطلاع) لمدراء الفروع والتنفيذي', function () { grantPerm_('boxes', ['branch', 'executive']); }],
    ['maint', 'بلاغات الفرع والصيانة: دور «صيانة» + الاطلاع للتنفيذي والجودة والمالية', function () { ensureMgmtRoles_(); grantPerm_('maint', ['executive', 'quality', 'finance']); }],
    ['driver_role', 'دور «نقل» (حساب السواق: يرى الشحنات ووجهتها، يستلم من التموين، ويسلّم الفرع بصورة) — ويُعاد تسمية «سواق» القديم', ensureDriverRole_],
    ['ops_role', 'دور «مدير التشغيل» (يرى الأسعار والتقارير والمتابعة — بدل منح مدير الفرع الأسعار)', ensureOpsRole_],
    ['demo', 'أدوات العهدة التجريبية TEST101', function () { seedDemoAssets_(force); }],
    ['item_type', 'قائمة «مستهلك / ماتيريال» في عمود ItemType بالكتالوج', itemTypeDropdown_],
    ['triggers', 'المشغّلات (النسخ الليلي + تغييرات الشيت)', function () { if (typeof ScriptApp !== 'undefined') installTriggers(); }]
  ];
  const log = steps.map(function (st) {
    try { st[2](); flushDirty_(); return { step: st[0], label: st[1], ok: true }; }
    catch (e) { console.error('setup ' + st[0], e); try { flushDirty_(); } catch (x) { /* تجاهل */ } return { step: st[0], label: st[1], ok: false, error: String((e && e.message) || e) }; }
  });
  const out = { version: SETUP_VERSION_, at: new Date().toISOString(), ok: log.every(function (l) { return l.ok; }), log: log };
  try { PropertiesService.getScriptProperties().setProperty('setup:log', JSON.stringify(out)); } catch (e) { /* تجاهل */ }
  return out;
}

const ITEM_TYPES_ = ['مستهلك', 'ماتيريال', 'أدوات', 'جهاز']; // الأدوات والأجهزة تُحسب على الطبيب فقط إن كانت حسبته «الكل» — الجهاز تطلبه الممرضة أو مدير الفرع
/** صنف تكتبه الممرضة بحرية (غير موجود في القائمة): يُضاف للكتالوج ويعلّم بهذه الفئة ليميّزه التموين */
const FREE_CATEGORY_ = 'حر — من الممرضة';
/* مراجعة الأصناف الحرة لدى التموين: اعتماد بسعر، أو مطابقة لصنف موجود (يصبح اسماً بديلاً له)، أو رفض */
const FREE_ST = { PENDING: 'بانتظار المراجعة', OK: 'معتمد', NO: 'مرفوض' };
const FREE_ITEMS_MAX_ = 5;
/** قائمة منسدلة في عمود ItemType (يقبل القيم الأخرى مع تحذير بدل الرفض) */
function itemTypeDropdown_() {
  if (typeof SpreadsheetApp === 'undefined' || !SpreadsheetApp.newDataValidation) return;
  const sh = sheet_('ItemsCatalog');
  const col = sheetValues_('ItemsCatalog')[0].indexOf('ItemType') + 1;
  if (!col) return;
  const rule = SpreadsheetApp.newDataValidation().requireValueInList(ITEM_TYPES_, true).setAllowInvalid(true).build();
  sh.getRange(2, col, Math.max(sh.getMaxRows() - 1, 1), 1).setDataValidation(rule);
}
/** حالة التجهيز للأدمن: إصدار الكود الذي يعمل الآن، آخر تشغيل وخطواته، وعدد أدوات TEST101 */
function getSetupStatus_() {
  const props = PropertiesService.getScriptProperties();
  let last = null;
  try { last = JSON.parse(props.getProperty('setup:log') || 'null'); } catch (e) { last = null; }
  return { version: SETUP_VERSION_, done: props.getProperty('setup:done') === SETUP_VERSION_, last: last,
    demoTools: read_('ItemsCatalog').rows.filter(function (r) { return /TEST101$/i.test(str_(r.ItemName)); }).length,
    assetTools: read_('ItemsCatalog').rows.filter(function (r) { return isAssetOwnership_(r.Ownership); }).length };
}
function runSetupNow_(user) {
  return withLock_(function () {
    const res = runSetupSteps_(true);
    if (res.ok) PropertiesService.getScriptProperties().setProperty('setup:done', SETUP_VERSION_);
    logAction_('', 'تشغيل التجهيز يدوياً: ' + (res.ok ? 'نجح' : 'فيه أخطاء'), user.name);
    return getSetupStatus_();
  });
}

/** صلاحية جديدة تُضاف للأدوار التي حُفظت صلاحياتها يدوياً (الافتراضية تأخذها تلقائياً) */
/** مرة واحدة: receipt_audit للتنفيذي والمالية وأدوار الجودة غير «أخصائي/ـة الجودة» (الأدوار بالصلاحيات الافتراضية تُكتب صراحة) */
function grantReceiptAudit_() {
  if (str_(getSetting_('ReceiptAuditGranted', ''))) return;
  const t = read_('Roles');
  if (t.headers.indexOf('Permissions') === -1) return;
  const ups = [];
  t.rows.forEach(function (r) {
    const sc = str_(r.Screen), v = str_(r.Permissions);
    if (['executive', 'finance', 'quality'].indexOf(sc) === -1 || v === 'none') return;
    if (sc === 'quality' && /أخصائ|اخصائ|specialist/i.test(str_(r.RoleName))) return;
    if (str_(r.RoleName) === OPS_ROLE_) return; // مدير التشغيل ليس من المالية/التنفيذي — يمنحه الأدمن إن أراد
    const list = !v || v === '*' ? (DEFAULT_PERMS[sc] || []).slice() : v.split(/[,،\s]+/);
    if (list.indexOf('receipt_audit') !== -1) return;
    ups.push({ row: r, obj: { Permissions: list.concat(['receipt_audit']).join(',') } });
  });
  if (ups.length) setMany_(t, ups);
  append_('Settings', { Key: 'ReceiptAuditGranted', Value: 'نعم', Notes: 'منح صلاحية تنبيهات مشاكل الاستلام تم مرة واحدة — بعدها الأدمن يعدّلها من الأدوار' });
}
function grantPerm_(perm, screens) {
  const t = read_('Roles');
  if (t.headers.indexOf('Permissions') === -1) return;
  const ups = t.rows.filter(function (r) {
    const v = str_(r.Permissions);
    return screens.indexOf(str_(r.Screen)) !== -1 && v && v !== '*' && v !== 'none' && v.split(/[,،\s]+/).indexOf(perm) === -1;
  }).map(function (r) { return { row: r, obj: { Permissions: str_(r.Permissions) + ',' + perm } }; });
  if (ups.length) setMany_(t, ups);
}

/**
 * أدوات عهدة تجريبية (اسمها ينتهي بـ TEST101) — مثال لمن يضيف الأدوات الحقيقية:
 * Ownership = عهدة، Serialized = نعم للأدوات ذات الرقم التسلسلي، وسعر للوحدة. تُضاف مرة واحدة ولا تتكرر، ويمكن حذفها لاحقاً.
 */
const DEMO_ASSETS_ = [
  ['Handpiece Low Speed TEST101', 'NSK', 'Handpiece', 1450, 'نعم'],
  ['Handpiece High Speed TEST101', 'NSK', 'Handpiece', 2150, 'نعم'],
  ['Ultrasonic Scaler TEST101', 'Woodpecker', 'Equipment', 3200, 'نعم'],
  ['Apex Locator TEST101', 'Morita', 'Equipment', 1875, 'نعم'],
  ['Intraoral Camera TEST101', 'Acteon', 'Equipment', 2730, 'نعم'],
  ['Curing Light TEST101', 'Woodpecker', 'Equipment', 785, ''],
  ['Amalgamator TEST101', 'SDI', 'Equipment', 640, ''],
  ['Dental Loupes TEST101', 'Univet', 'Equipment', 1190, '']
];
function seedDemoAssets_(force) {
  // تلقائياً: شيت العيادة فقط (بريدة/عنيزة) · يدوياً من الأدمن: دائماً
  if (!force && !read_('Clinics').rows.some(function (r) { return /buraydah|unayzah|بريدة|عنيزة/i.test(str_(r.Branch)); })) return;
  const have = {};
  read_('ItemsCatalog').rows.forEach(function (r) { have[str_(r.ItemName).toLowerCase()] = true; });
  DEMO_ASSETS_.forEach(function (d) {
    if (have[d[0].toLowerCase()]) return;
    append_('ItemsCatalog', { ItemName: d[0], CommercialName: d[1], Category: d[2], Price: d[3], Ownership: 'عهدة', Serialized: d[4] });
  });
}

function seedLabSetup_() {
  if (read_('LabMaterials').rows.length === 0) LAB_MATERIALS_DEFAULT.forEach(function (m) { append_('LabMaterials', { Material: m }); });
  if (!read_('Settings').rows.some(function (r) { return str_(r.Key) === 'LabTurnaroundDays'; })) {
    append_('Settings', { Key: 'LabTurnaroundDays', Value: LAB_TURNAROUND_DEFAULT, Notes: 'أيام تنفيذ المعمل الافتراضية: موعد المعمل = تاريخ السكان + هذا العدد (ولكل معمل عمود TurnaroundDays في تبويب Labs)' });
  }
}

/** مفتاح مقارنة أسماء العيادات: بلا مسافات/شرطات/حالة أحرف، ويصحح تهجئة Steralization */
function clinicMatchKey_(v) { return str_(v).toLowerCase().replace(/steraliz/g, 'steriliz').replace(/[\s\-–—_]+/g, ''); }

/**
 * يجعل تبويب Clinics مطابقاً للقائمة المعتمدة (22 عيادة: بريدة وعنيزة) — فقط في شيت عيادات بريدة/عنيزة.
 * قبل التعديل تُؤخذ نسخة احتياطية، وتُصحَّح أسماء العيادات في Users وDoctors إن تطابقت (مثل Steralization- Buraydah).
 */
function migrateClinics_(force) {
  // الترحيل للقائمة الرسمية مرة واحدة فقط (أول تجهيز) — لا يمسح تعديلات الأدمن عند تحديثات لاحقة
  if (!force && PropertiesService.getScriptProperties().getProperty('setup:done')) return;
  const t = read_('Clinics');
  if (!t.rows.some(function (r) { return /buraydah|unayzah|بريدة|عنيزة/i.test(str_(r.Branch)); })) return; // ليس شيت العيادة
  const target = DEFAULT_CLINICS_;
  const same = t.rows.filter(function (r) { return str_(r.ClinicName); }).map(function (r) { return [str_(r.ClinicName), str_(r.Branch), str_(r.Type)].join('|'); });
  if (same.length === target.length && target.every(function (c, i) { return same[i] === c.join('|'); })) return;
  try { runBackup_('النظام (قبل تحديث العيادات)'); } catch (e) { console.error(e); }
  const sh = sheet_('Clinics');
  const values = sheetValues_('Clinics');
  const head = values[0];
  const width = head.length;
  const iName = head.indexOf('ClinicName'), iBranch = head.indexOf('Branch'), iType = head.indexOf('Type');
  const oldCount = Math.max(0, sh.getLastRow() - 1);
  const rows = [];
  for (let k = 0; k < Math.max(oldCount, target.length); k++) {
    const row = []; for (let j = 0; j < width; j++) row.push('');
    if (k < target.length) { row[iName] = target[k][0]; row[iBranch] = target[k][1]; row[iType] = target[k][2]; }
    rows.push(row);
  }
  sh.getRange(2, 1, rows.length, width).setValues(rows);
  markDirty_('Clinics');
  // تصحيح المراجع في Users/Doctors (قائمة مفصولة بفواصل)
  const byKey = {};
  target.forEach(function (c) { byKey[clinicMatchKey_(c[0])] = c[0]; });
  const unknown = {};
  [['Users', 'Clinic'], ['Doctors', 'Clinic']].forEach(function (pair) {
    const tb = read_(pair[0]);
    const ups = [];
    tb.rows.forEach(function (r) {
      const raw = str_(r[pair[1]]); if (!raw) return;
      let changed = false;
      const parts = raw.split(/[,،]/).map(function (x) {
        const v = x.trim(), hit = byKey[clinicMatchKey_(v)];
        if (hit && hit !== v) { changed = true; return hit; }
        if (!hit && /clinic|steril|derma/i.test(v) && !isSpecialtyWord_(v)) unknown[v] = true;
        return v;
      });
      if (changed) ups.push({ row: r, obj: (function () { const o = {}; o[pair[1]] = parts.join(', '); return o; })() });
    });
    if (ups.length) setMany_(tb, ups);
  });
  logAction_('', 'تحديث تبويب العيادات للقائمة المعتمدة (' + target.length + ' عيادة)' +
    (Object.keys(unknown).length ? ' — أسماء قديمة تحتاج ربطاً في Users/Doctors: ' + Object.keys(unknown).join('، ') : ''), 'النظام');
}

/** العيادات الافتراضية لتجهيز نظام جديد فقط — بعدها تبويب Clinics هو المرجع (أضف/احذف صفوفاً منه مباشرة) */
const UNAYZAH_DENTAL_ = 10;
const DEFAULT_CLINICS_ = (function () {
  const out = [];
  for (let i = 1; i <= 12; i++) out.push(['Dental Clinic ' + i + ' - Buraydah', 'Buraydah', 'Dentistry']);
  ['Derma Hydrafacial', 'Derma Clarity', 'Derma Gentle Pro', 'Derma CLINIC'].forEach(function (n) { out.push([n, 'Buraydah', 'Dermatology']); });
  for (let j = 1; j <= UNAYZAH_DENTAL_; j++) out.push(['Dental Clinic ' + j + ' - Unayzah', 'Unayzah', 'Dentistry']);
  out.push(['Sterilization - Buraydah', 'Buraydah', 'Sterilization'], ['Sterilization - Unayzah', 'Unayzah', 'Sterilization']);
  return out;
})();

/* =====================================================================
 *  المناطق المشتركة: «مستهلكات عيادة» (بدون طبيب) للتعقيم وغرفة الفرز وغرف أجهزة الجلدية (Hydrafacial / Clarity / Gentle Pro)
 *  أما عيادات الأطباء فطلبها «طلب طبيب»: تُختار العيادة ثم الطبيب، والاستهلاك يُحسب على الطبيب
 * ===================================================================== */
// غرف أجهزة الجلدية (Gentle Pro / GentleMax / Hydrafacial / Clarity): بلا طبيب، ويعتمد طلبها مدير الفرع
const DEVICE_ROOM_RE_ = /hydra\s*facial|clarity|gentle|جنتل|هيدرا|هايدرا|كلاريتي/i;
const SHARED_AREA_RE_ = /ster[ia]li|تعقيم|triage|فرز/i;
function isDeviceRoom_(c) { return !!c && DEVICE_ROOM_RE_.test(str_(c.name) + ' ' + str_(c.type)); }
function isSharedArea_(c) { return !!c && (SHARED_AREA_RE_.test(str_(c.name) + ' ' + str_(c.type)) || isDeviceRoom_(c)); }
/** العيادات التي تقبل «مستهلكات عيادة» (بدون طبيب): المناطق المشتركة + كل عيادات الأسنان */
function clinicConsumablesOk_(c) { return isSharedArea_(c) || (!!c && (normDept_(c.type) || normDept_(c.name)) === 'أسنان'); }
function ensureTriageRooms_() {
  const cs = getClinics_();
  const branches = cs.map(function (c) { return c.branch; }).filter(function (b, i, a) { return b && a.indexOf(b) === i; });
  branches.forEach(function (b) {
    if (cs.some(function (c) { return c.branch === b && /triage|فرز/i.test(c.name + ' ' + c.type); })) return;
    append_('Clinics', { ClinicName: 'Triage Room - ' + b, Branch: b, Type: 'Triage' });
  });
}

/** عيادات الأسنان في عنيزة حتى 10 — تُضاف الناقصة فقط (لا يُحذف ولا يُعاد ترتيب شيء) */
function ensureUnayzahClinics_() {
  const cs = getClinics_();
  if (!cs.some(function (c) { return /unayzah|عنيزة/i.test(c.branch); })) return; // شيت بلا فرع عنيزة
  const branch = (cs.filter(function (c) { return /unayzah|عنيزة/i.test(c.branch); })[0] || {}).branch;
  for (let i = 1; i <= UNAYZAH_DENTAL_; i++) {
    const name = 'Dental Clinic ' + i + ' - Unayzah';
    if (cs.some(function (c) { return clinicMatchKey_(c.name) === clinicMatchKey_(name); })) continue;
    append_('Clinics', { ClinicName: name, Branch: branch, Type: 'Dentistry' });
  }
}

function setupSheets() {
  const ss = ss_();
  Object.keys(SCHEMA).forEach(function (name) { sheet_(name); });
  ['Users', 'Requests', 'RequestItems'].forEach(function (n) { sheet_(n).setFrozenRows(1); });

  const def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);

  if (read_('Roles').rows.length === 0) {
    DEFAULT_ROLES.forEach(function (r) { append_('Roles', { RoleName: r[0], Screen: r[1] }); });
  }
  if (read_('Users').rows.length === 0) {
    append_('Users', { Name: 'المدير', Password: '1234', Role: 'أدمن' });
  }
  if (read_('Clinics').rows.length === 0) {
    DEFAULT_CLINICS_.forEach(function (c) { append_('Clinics', { ClinicName: c[0], Branch: c[1], Type: c[2] }); });
  }
  if (read_('LabWorkTypes').rows.length === 0) {
    LAB_WORK_TYPES_DEFAULT.forEach(function (w) { append_('LabWorkTypes', { WorkType: w }); });
  }
  if (read_('Labs').rows.length === 0) append_('Labs', { LabName: 'المعمل الداخلي', Type: 'داخلي', Active: 'نعم' });
  if (read_('LabMaterials').rows.length === 0) LAB_MATERIALS_DEFAULT.forEach(function (m) { append_('LabMaterials', { Material: m }); });
  if (!read_('Settings').rows.some(function (r) { return str_(r.Key) === 'LabTurnaroundDays'; })) {
    append_('Settings', { Key: 'LabTurnaroundDays', Value: LAB_TURNAROUND_DEFAULT, Notes: 'أيام تنفيذ المعمل الافتراضية: موعد المعمل = تاريخ السكان + هذا العدد (ولكل معمل عمود TurnaroundDays في تبويب Labs)' });
  }
  if (read_('ItemsCatalog').rows.length === 0) {
    [
      'MICRO BRUSH FINE', 'MICRO BRUSH SUPER FINE', 'PROPHY PASTE', 'PROPHY BRUSH',
      'MIXING PED', 'Itero Sleeve', 'IVOCLAR TETRIC N BOND 6G', 'Etchant Blue Tip',
      'INVISALIGN REMOVAL', 'Ivoclar Tetric-N A2', 'Shofu Flowable Plus A2',
      'B&E ACID ETCH x3 Sy x5ml', 'Ver-Dent Needle bur', 'JOTA WHITE STONE',
      'PD METAL STRIP DUBBLE SAID x12', 'PD METAL STRIP ONE SIDE x12', 'DENTAL FLOSS'
    ].forEach(function (i) { append_('ItemsCatalog', { ItemName: i }); });
  }
  flushDirty_(); // يُبطل كاش التبويبات التي أنشأناها/ملأناها
  migrateRoles_();
  try { installTriggers(); } catch (e) { console.error(e); } // يحتاج صلاحية المشغّلات
  try {
    SpreadsheetApp.getUi().alert('تم تجهيز التبويبات. غيّر كلمة سر "المدير" بعد أول دخول، ثم أضف العيادات والأطباء والمستخدمين.');
  } catch (e) { /* يعمل بدون واجهة (مثلاً من المشغّلات) */ }
}

/* =====================================================================
 *  نقاط الدخول
 * ===================================================================== */

function doGet() {
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('MasarX · مسار اكس') // add the client company name after a dash here when requested
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** يضمّن ملف HTML آخر (مثل JavaScript.html) داخل Index عبر <?!= include_('JavaScript'); ?>
 *  ينتهي بـ "_" فلا يمكن استدعاؤه من المتصفح عبر google.script.run */
function include_(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

/** للاستضافة الخارجية (GitHub Pages...) عبر fetch — نفس عقد api() */
function doPost(e) {
  let out;
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    out = { ok: true, data: api(body.token, body.fn, body.args, body.pk ? { pk: 1 } : null) };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * الموزّع الوحيد المكشوف للواجهة.
 * كل دالة معرّفة بالشاشات المسموح لها؛ '*' = أي مستخدم مسجّل.
 */
function api(token, fn, args, opts) {
  NO_PRICES_ = false; PRICE_VIEW_ = 'all'; NK_ = '';
  let out = apiCore_(token, fn, args);
  // طبيبة الجلدية: لا تصل لمتصفحها أي أسعار أو قيم (حتى لو كانت مكتوبة في الشيت)
  if (NO_PRICES_) out = stripPrices_(out);
  return opts && opts.pk ? pack_(out) : out;
}

/**
 * تقليص حجم الرد: القوائم الطويلة من كائنات بنفس الحقول تُرسل كأعمدة {__pk: [الحقول], r: [[القيم]…]}
 * بدل تكرار أسماء الحقول في كل صف (يقارب نصف الحجم). الواجهة تفكّها تلقائياً؛ يُفعَّل فقط إن طلبته الواجهة.
 */
const PACK_MIN_ = 8;
function pack_(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const first = v[0];
    if (v.length >= PACK_MIN_ && first && typeof first === 'object' && !Array.isArray(first)) {
      const keys = Object.keys(first), n = keys.length;
      let same = true;
      for (let i = 1; i < v.length && same; i++) {
        const o = v[i];
        if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).length !== n) { same = false; break; }
        for (let j = 0; j < n; j++) if (!(keys[j] in o)) { same = false; break; }
      }
      if (same) return { __pk: keys, r: v.map(function (o) { return keys.map(function (k) { return pack_(o[k]); }); }) };
    }
    return v.map(pack_);
  }
  const o = {};
  for (const k in v) if (Object.prototype.hasOwnProperty.call(v, k)) o[k] = pack_(v[k]);
  return o;
}

/**
 * الأطباء والتمريض (والمعمل والهاوس كيبر): يرون «التموين» بدل اسم موظف التموين الذي حدّث الحالة أو أرسل الشحنة.
 * الإدارة والجودة والأدمن والمالية والتموين نفسه: الأسماء كما هي. يُطبَّق على كل نتيجة قبل إرسالها (لا تصل الأسماء لأجهزتهم).
 */
const STAFF_MASKED_SCREENS_ = ['nurse', 'doctor', 'lab', 'housekeeper'];
const PROC_DEPT_LABEL_ = 'التموين';
function maskStaff_(user, v) {
  if (!user || STAFF_MASKED_SCREENS_.indexOf(user.screen) === -1) return v;
  (function walk(x, depth) {
    if (!x || typeof x !== 'object' || depth > 8) return;
    if (Array.isArray(x)) { x.forEach(function (y) { walk(y, depth + 1); }); return; }
    if (x.sentBy) x.sentBy = PROC_DEPT_LABEL_;
    if (x.dispatchedBy) x.dispatchedBy = PROC_DEPT_LABEL_;
    if (x.decidedBy) x.decidedBy = PROC_DEPT_LABEL_;
    if (x.lastBy && x.lastBy.by) x.lastBy.by = PROC_DEPT_LABEL_;
    if (x.stageBy) Object.keys(x.stageBy).forEach(function (k) { if (x.stageBy[k] && x.stageBy[k].by) x.stageBy[k].by = PROC_DEPT_LABEL_; });
    Object.keys(x).forEach(function (k) { if (k !== 'stageBy' && k !== 'lastBy') walk(x[k], depth + 1); });
  })(v, 0);
  return v;
}
function apiCore_(token, fn, args) {
  MEMO_ = {};
  args = Array.isArray(args) ? args : [];
  fn = String(fn);
  // القراءة من الكاش في كل العمليات؛ الكتابات تتحقق من الشيت الحي (withLock_ / setMany_)
  CACHED_READS_ = true;
  SCOPE_BRANCH_ = '';
  const plan = planKey_(fn, args);
  preamble_(token, plan, fn === 'login' ? 'lf:' + loginKey_(str_(args[0])) : '');
  autoSetup_();
  try {
    if (fn === 'login') return sanitize_(login_(args[0], args[1], args[2]));
    if (fn === 'logout') { logout_(token); return true; }
    // إيقاظ الخادم وتسخين كاش المستخدمين والأدوار أثناء كتابة بيانات الدخول (بدون جلسة، لا يُرجع بيانات)
    if (fn === 'ping') { read_('Users'); getRoles_(); return true; }
    if (fn === 'batch') return batch_(token, args[0]);
    // صفحة السواق (بدون حساب): الرمز السري للبوكس أو لرابط المهام هو الصلاحية
    // صفحات السواق بالرابط أُلغيت: السواق يدخل بحسابه (دور «سواق») — الرابط القديم والـ QR يطلبان تسجيل الدخول
    if (fn === 'boxInfo' || fn === 'boxDeliver' || fn === 'driverTasks' || fn === 'boxPickup') throw new Error('ERR_DRIVER_LOGIN');
    const def = API_[fn];
    if (!def) throw new Error('ERR_UNKNOWN_FN');
    const user = session_(token);
    if (!allowed_(def, user) && !finViewCall_(user, fn)) throw new Error('ERR_FORBIDDEN');
    if (user.finView) finViewCall_(user, fn);
    return maskStaff_(user, sanitize_(def.fn.apply(null, [user].concat(args))));
  } finally {
    if (MEMO_.dirty && Object.keys(MEMO_.dirty).length && fn !== 'login' && fn !== 'logout' && fn !== 'ping' && fn.indexOf('get') !== 0) markSheetWrite_();
    flushDirty_();
    savePlan_(plan);
    CACHED_READS_ = false;
    SCOPE_BRANCH_ = '';
  }
}

/**
 * الخطة البديلة (الرابط القديم على GitHub + هذا الشيت): الشيت نسخة من قاعدة البيانات تُحدَّث كل 15 دقيقة،
 * وفيه تبويب _SYNC. أي حفظ من الموظفين هنا يُسجَّل وقته في _SYNC!B3، فتتوقف المزامنة عن الكتابة فوقه
 * حتى تُستورد بيانات الشيت لقاعدة البيانات (لا يضيع عمل وقت التعطل). التبويب غير موجود = لا شيء.
 */
function markSheetWrite_() {
  try {
    const sh = ss_().getSheetByName('_SYNC');
    if (sh) sh.getRange(3, 1, 1, 2).setValues([['sheet_written_at', new Date().toISOString()]]);
  } catch (e) { /* لا يمنع الحفظ نفسه */ }
}

/* ---------------------------------------------------------------------
 *  تقليل رحلات الكاش في كل استدعاء:
 *  1) رحلة واحدة في البداية تجلب: علامة التجهيز + الجلسة + إصدارات التبويبات + خطة الاستدعاء
 *  2) «خطة» كل دالة = التبويبات التي قرأتها آخر مرة وعدد أجزائها → تُجلب كلها في رحلة واحدة
 *     بدل رحلة لكل تبويب. الخطة تتعلم تلقائياً وتُحدَّث فقط إن تغيرت.
 * --------------------------------------------------------------------- */
function planKey_(fn, args) {
  if (fn === 'batch') return 'tp:batch:' + (Array.isArray(args[0]) ? args[0].map(function (c) { return String(c && c[0]); }).join(',') : '');
  if (fn === 'login') return 'tp:login:' + loginKey_(str_(args[0])).slice(0, 80);
  if (fn === 'logout') return '';
  return 'tp:' + fn;
}
function preamble_(token, plan, extraKey) {
  const keys = ['setup:ok'].concat(Object.keys(SCHEMA).map(function (n) { return 'v:' + n; }));
  if (token) keys.push('s:' + token);
  if (plan) keys.push(plan);
  if (extraKey) keys.push(extraKey);
  let got;
  try { got = cache_().getAll(keys) || {}; } catch (e) { return; } // الكاش غير متاح: كل دالة تقرأ بنفسها
  MEMO_.pre = got;
  MEMO_.preKeys = {};
  keys.forEach(function (k) { MEMO_.preKeys[k] = true; });
  const ver = {};
  Object.keys(got).forEach(function (k) { if (k.indexOf('v:') === 0) ver[k] = got[k]; });
  MEMO_.ver = ver;
  MEMO_.planWas = plan && got[plan] ? got[plan] : '';
  if (MEMO_.planWas) prefetchTables_(MEMO_.planWas);
}
/** قيمة من رحلة البداية إن جُلبت فيها، وإلا من الكاش مباشرة */
function preGet_(key) {
  if (MEMO_.preKeys && MEMO_.preKeys[key]) { const v = MEMO_.pre[key]; return v === undefined ? null : v; }
  return cache_().get(key);
}
function prefetchTables_(planStr) {
  let plan;
  try { plan = JSON.parse(planStr); } catch (e) { return; }
  const ver = MEMO_.ver || {}, keys = [];
  Object.keys(plan).forEach(function (name) {
    const v = ver['v:' + name];
    if (!v || !SCHEMA[name]) return;
    keys.push('n:' + name + ':' + v);
    // الأجزاء المتوقعة + جزء احتياطي لنمو التبويب
    for (let i = 0; i <= Math.min(Number(plan[name]) || 1, 199); i++) keys.push('c:' + name + ':' + v + ':' + i);
  });
  if (!keys.length) return;
  try { MEMO_.pf = cache_().getAll(keys) || {}; } catch (e) { MEMO_.pf = null; }
}
function savePlan_(plan) {
  if (!plan || !MEMO_.used) return;
  const s = JSON.stringify(MEMO_.used);
  if (s === MEMO_.planWas || s === '{}') return;
  try { cache_().put(plan, s, 21600); } catch (e) { /* الكاش اختياري */ }
}

/**
 * عدة عمليات قراءة في تنفيذ واحد (تقلل عدد الاستدعاءات المتزامنة على Apps Script).
 * calls = [[fn, args], ...] → [{ok, data} | {ok:false, error}, ...]
 */
const BATCH_MAX = 12;
/** يسمح بالدالة إن كانت شاشة المستخدم ضمن screens، أو لديه الصلاحية perm (للأدوار الإدارية) */
function allowed_(def, user) {
  if (def.screens === '*' || def.screens.indexOf(user.screen) !== -1) return true;
  // الأدمن يملك كل تبويبات التموين وعملياتها (الطلبات، الأصناف الحرة، البوكسات…)
  if (user.screen === 'admin' && def.screens.indexOf('procurement') !== -1) return true;
  return [].concat(def.perm || []).some(function (p) { return (user.perms || []).indexOf(p) !== -1; });
}

function batch_(token, calls) {
  if (!Array.isArray(calls) || !calls.length || calls.length > BATCH_MAX) throw new Error('ERR_BAD_BATCH');
  return runBatch_(session_(token), calls);
}

function runBatch_(user, calls) {
  return calls.map(function (c) {
    try {
      const fn = String(c && c[0]);
      const def = API_[fn];
      if (!def || fn.indexOf('get') !== 0) throw new Error('ERR_UNKNOWN_FN'); // القراءة فقط
      if (!allowed_(def, user) && !finViewCall_(user, fn)) throw new Error('ERR_FORBIDDEN');
      if (user.finView) finViewCall_(user, fn);
      return { ok: true, data: maskStaff_(user, sanitize_(def.fn.apply(null, [user].concat(Array.isArray(c[1]) ? c[1] : [])))) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });
}

const ALL = '*';
/* «قواعد الطلبات»: التموين والمالية والتنفيذية والجودة (والأدمن) — بالشاشة نفسها حتى لو عُدّلت صلاحيات الدور، أو بصلاحية order_rules لأي دور إداري */
const RULES_SCREENS_ = ['procurement', 'finance', 'executive', 'quality', 'admin'];
const MGMT = MGMT_SCREENS;
const API_ = {
  getRequestReturns:         { screens: ['nurse','doctor','procurement','admin','finance','quality','executive','branch'], fn: getRequestReturns_ },
  createRequestReturn:       { screens: ['nurse'], fn: createRequestReturn_ },
  receiveRequestReturn:      { screens: ['procurement'], fn: receiveRequestReturn_ },
  cancelRequestReturn:       { screens: ['nurse'], fn: cancelRequestReturn_ },
  getConfig:                 { screens: ALL, fn: getConfig_ },
  getOrderRules:             { screens: ALL, fn: getOrderRules_ },
  saveOrderRules:            { screens: RULES_SCREENS_, perm: 'order_rules', fn: saveOrderRules_ },
  changePassword:            { screens: ALL, fn: changePassword_ },
  savePushSub:               { screens: ALL, fn: savePushSub_ },
  removePushSub:             { screens: ALL, fn: removePushSub_ },
  testPush:                  { screens: ALL, fn: testPush_ },
  getAlerts:                 { screens: ALL, fn: getAlerts_ },
  getNotices:                { screens: ALL, fn: getNotices_ },
  getDoctors:                { screens: ['nurse'], fn: getDoctors_ },
  getDoctorProfile:          { screens: ['nurse'], fn: getDoctorProfile_ },
  createRequest:             { screens: ['nurse', 'lab'], fn: createRequest_ },
  getMyRequests:             { screens: ['nurse', 'lab'], fn: getMyRequests_ },
  receiveShipment:           { screens: ['nurse', 'lab'], fn: receiveShipment_ },
  createReceiptIssue:        { screens: ['nurse', 'lab'], fn: createReceiptIssue_ },
  getReceiptIssues:          { screens: ['procurement'], perm: 'receipt_audit', fn: getReceiptIssues_ },
  decideReceiptIssue:        { screens: ['procurement'], fn: decideReceiptIssue_ },
  financeReceiptIssue:       { screens: [], perm: 'finance', fn: financeReceiptIssue_ },
  resubmitRequest:           { screens: ['nurse'], fn: resubmitRequest_ },
  withdrawRequest:           { screens: ['nurse'], fn: withdrawRequest_ },
  removeMyItems:             { screens: ['nurse', 'lab'], fn: removeMyItems_ },
  getRequestAudit:           { screens: ['admin'], fn: getRequestAudit_ },
  getDoctorItemStats:        { screens: ['finance', 'quality', 'admin'], fn: getDoctorItemStats_ },
  adminRemoveItem:           { screens: ['admin'], fn: adminRemoveItem_ },
  adminDeleteRequest:        { screens: ['admin'], fn: adminDeleteRequest_ },
  adminSetItemQty:           { screens: ['admin'], fn: adminSetItemQty_ },
  getExtOrders:              { screens: ['procurement', 'admin'], fn: getExtOrders_ },
  getNurseIssues:            { screens: ['nurse'], perm: 'surveys', fn: getNurseIssues_ },
  addNurseIssue:             { screens: ['nurse'], fn: addNurseIssue_ },
  setNurseIssueStatus:       { screens: [], perm: 'surveys', fn: setNurseIssueStatus_ },
  saveExtOrder:              { screens: ['procurement'], fn: saveExtOrder_ },
  addExtOrderItems:          { screens: ['procurement'], fn: addExtOrderItems_ },
  deleteExtOrder:            { screens: ['procurement'], fn: deleteExtOrder_ },
  extOrderStatus:            { screens: ['procurement'], fn: extOrderStatus_ },
  extOrderQuick:             { screens: ['procurement'], fn: extOrderQuick_ },
  extOrderImport:            { screens: ['procurement'], fn: extOrderImport_ },
  extOrderRfq:               { screens: ['procurement'], fn: extOrderRfq_ },
  adminRestoreRequest:       { screens: ['admin'], fn: adminRestoreRequest_ },
  getDeletedRequests:        { screens: ['admin'], fn: getDeletedRequests_ },
  adminRestoreItem:          { screens: ['admin'], fn: adminRestoreItem_ },
  editRequestItems:          { screens: ['nurse'], fn: editRequestItems_ },
  getShipmentSignatures:     { screens: ['nurse'], fn: getShipmentSignatures_ },
  getRequests:               { screens: ['procurement'].concat(MGMT), fn: getRequestsApi_ },
  getRequestItemsFull:       { screens: ['procurement'].concat(MGMT), fn: getRequestItemsFull_ },
  exportRequestItems:        { screens: ['procurement'].concat(MGMT), fn: function (u, ids) { return cachedRead_(function () { return exportRequestItems_(u, ids); }); } },
  updateItemApproval:        { screens: ['procurement'], fn: updateItemApproval_ },
  dispatchItems:             { screens: ['procurement'], fn: dispatchItems_ },
  getAssetDoctors:           { screens: ['procurement'], fn: getAssetDoctors_ },
  proposeSubstitute:         { screens: ['procurement'], fn: proposeSubstitute_ },
  getFreeItems:              { screens: ['procurement'], fn: getFreeItems_ },
  reviewFreeItems:           { screens: ['procurement'], fn: reviewFreeItems_ },
  reviewSubstitute:          { screens: ['doctor'], fn: reviewSubstitute_ },
  setItemsStatus:            { screens: ['procurement'], fn: setItemsStatus_ },
  rejectItems:               { screens: ['procurement'], fn: rejectItems_ },
  closeRemaining:            { screens: ['procurement', 'admin'], fn: closeRemaining_ },
  getRevertPlan:             { screens: ['procurement'], fn: function (u, id) { return cachedRead_(function () { return revertPlan_(id).plan; }); } },
  revertStep:                { screens: ['procurement'], fn: revertStep_ },
  getReversals:              { screens: ['procurement'], perm: 'monitor', fn: getReversals_ },
  bulkUpdateStatus:          { screens: ['procurement'], fn: bulkUpdateStatus_ },
  cancelRequests:            { screens: ['procurement'], fn: cancelRequests_ },
  cancelAsDuplicate:         { screens: ['procurement', 'admin'], fn: cancelAsDuplicate_ },
  findDuplicates:            { screens: ['procurement', 'admin'], fn: findDuplicates_ },
  cancelReplacedBy:          { screens: ['procurement', 'admin'], fn: cancelReplacedBy_ },
  getProcOwners:             { screens: MGMT_SCREENS, fn: getProcOwners_ },
  getDoctorRequests:         { screens: ['doctor', 'branch'], fn: getDoctorRequests_ },
  getDoctorReviewContext:    { screens: ['doctor', 'procurement'].concat(MGMT), fn: function (user, id) { return { priceAccess: priceVisible_() ? 'all' : 'none', items: getRequestItemsWithCatalog_(user, id) }; } },
  getRequestItemsWithCatalog:{ screens: ['doctor', 'procurement'].concat(MGMT), fn: getRequestItemsWithCatalog_ },
  doctorReview:              { screens: ['doctor', 'branch'], fn: doctorReview_ },
  getRequestItems:           { screens: ALL, fn: getRequestItemsApi_ },
  getRequestDetail:          { screens: ALL, fn: getRequestDetail_ },
  getComments:               { screens: ALL, fn: getCommentsApi_ },
  addComment:                { screens: ALL, fn: addComment_ },
  getItemNotes:              { screens: ALL, fn: getItemNotesApi_ },
  addItemNote:               { screens: ALL, fn: addItemNote_ },
  addComplaint:              { screens: ALL, fn: addComplaint_ },
  getComplaints:             { screens: ['procurement'], perm: 'complaints', fn: getComplaints_ },
  // إغلاق البلاغات للجودة والإدارة التنفيذية فقط (التموين يطّلع ويعلّق)
  resolveComplaint:          { screens: [], perm: 'complaints_close', fn: resolveComplaint_ },
  complaintProgress:         { screens: ['procurement'], fn: complaintProgress_ },
  getDoctorReport:           { screens: ['doctor'], perm: 'reports', fn: getDoctorReport_ },
  getReportDoctors:          { screens: [], perm: 'reports', fn: getReportDoctors_ },
  getStatsReport:            { screens: [], perm: 'reports', fn: getStatsReport_ },
  getTypeReport:             { screens: [], perm: 'reports', fn: getTypeReport_ },
  getDelayReport:            { screens: ['procurement'], perm: ['reports', 'governance'], fn: getDelayReport_ },
  getRequestNotes:           { screens: ['procurement'], perm: ['reports', 'governance'], fn: getRequestNotes_ },
  getGovernance:             { screens: [], perm: 'governance', fn: getGovernance_ },
  addNotice:                 { screens: [], perm: 'notices', fn: addNotice_ },
  getExecutiveStats:         { screens: [], perm: 'overview', fn: getExecutiveStats_ },
  getQualityReport:          { screens: [], perm: 'overview', fn: function (u, m) { return getQualityReport_(m); } },
  getQualityTrend:           { screens: [], perm: 'overview', fn: function (u, n) { return getQualityTrend_(n); } },
  getUsers:                  { screens: [], perm: 'users', fn: getUsers_ },
  getBackupStatus:           { screens: [], perm: 'users', fn: function () { return backupStatus_(); } },
  getNotifyConfig:           { screens: [], perm: 'users', fn: function () { return getNotifyConfig_(); } },
  getRequestFlows:           { screens: [], perm: 'users', fn: function () { return getRequestFlows_(); } },
  saveRequestFlows:          { screens: [], perm: 'users', fn: saveRequestFlows_ },
  // بلاغات الفرع والصيانة: مدير الفرع يرفع، الصيانة تنفذ، والإدارة بصلاحية maint تتابع وتعتمد
  getMaintConfig:            { screens: ['branch', 'maintenance', 'admin'], perm: 'maint', fn: getMaintConfig_ },
  getMaintTickets:           { screens: ['branch', 'maintenance', 'admin'], perm: 'maint', fn: getMaintTickets_ },
  createMaintTicket:         { screens: ['branch'], fn: createMaintTicket_ },
  updateMaintTicket:         { screens: ['branch', 'maintenance', 'admin'], perm: 'maint', fn: updateMaintTicket_ },
  getMaintStats:             { screens: ['maintenance', 'admin'], perm: 'maint', fn: getMaintStats_ },
  saveMaintConfig:           { screens: ['executive', 'admin'], fn: saveMaintConfig_ },
  getMaintTasks:             { screens: ['maintenance', 'admin', 'executive', 'finance'], fn: getMaintTasks_ },
  getMaintTaskLog:           { screens: ['maintenance', 'admin', 'executive', 'finance'], fn: getMaintTaskLog_ },
  saveMaintTask:             { screens: ['maintenance', 'admin', 'executive'], fn: saveMaintTask_ },
  bulkUpdateMaintTasks:      { screens: ['maintenance', 'admin', 'executive'], fn: bulkUpdateMaintTasks_ },
  importMaintTasks:          { screens: ['admin'], fn: importMaintTasks_ }, // الاستيراد للأدمن فقط — الصيانة لا تتحكم في البيانات المنقولة
  saveNotifyConfig:          { screens: [], perm: 'users', fn: saveNotifyConfig_ },
  getSetupStatus:            { screens: [], perm: 'users', fn: function () { return getSetupStatus_(); } },
  runSetupNow:               { screens: [], perm: 'users', fn: runSetupNow_ },
  backupNow:                 { screens: [], perm: 'users', fn: function (user) { return runBackup_(user.name); } },
  getDoctorLinks:            { screens: [], perm: 'users', fn: getDoctorLinks_ },
  previewDoctorLink:         { screens: [], perm: 'users', fn: previewDoctorLink_ },
  createUser:                { screens: [], perm: 'users', fn: createUser_ },
  updateUser:                { screens: [], perm: 'users', fn: updateUser_ },
  getOpenRequestsOf:         { screens: [], perm: 'users', fn: getOpenRequestsOf_ },
  transferRequests:          { screens: [], perm: 'users', fn: transferRequests_ },
  deleteUser:                { screens: [], perm: 'users', fn: deleteUser_ },
  getRoles:                  { screens: [], perm: 'users', fn: function () { return getRoles_(); } },
  getMonitor:                { screens: [], perm: 'monitor', fn: getMonitor_ },
  // دورة الطلب الشهري (من رفع طلبه ومن لم يرفع) — تظهر للتموين أعلى صفحة الطلبات
  getMonthlyCycle:           { screens: ['procurement'], perm: 'monitor', fn: function (u) { return cachedRead_(function () { return getMonitor_(u, {}).cycle; }); } },
  getDoctorsLive:            { screens: [], perm: 'doctors_live', fn: getDoctorsLive_ },
  getMySurvey:               { screens: ['doctor'], fn: getMySurvey_ },
  getDoctorPriceAccess:      { screens: [], perm: 'doctor_prices', fn: getDoctorPriceAccess_ },
  setDoctorPriceAccess:      { screens: [], perm: 'doctor_prices', fn: setDoctorPriceAccess_ },
  submitSurvey:              { screens: ['doctor'], fn: submitSurvey_ },
  getSurveyResults:          { screens: [], perm: 'surveys', fn: getSurveyResults_ },
  remindSurvey:              { screens: [], perm: 'surveys', fn: remindSurvey_ },
  // المعمل
  getLabConfig:              { screens: ['nurse', 'doctor', 'lab'], perm: 'lab_view', fn: getLabConfig_ },
  createLabCase:             { screens: ['nurse'], fn: createLabCase_ },
  getMyLabCases:             { screens: ['nurse'], fn: function (u, o) { return queryLabCases_(u, { nurse: u.name }, o); } },
  getDoctorLabCases:         { screens: ['doctor'], fn: function (u, o) { return queryLabCases_(u, { doctorUser: u }, o); } },
  getLabCases:               { screens: ['lab'], perm: 'lab_view', fn: function (u, o) { return queryLabCases_(u, {}, o); } },
  getLabCase:                { screens: ['nurse', 'doctor', 'lab'], perm: 'lab_view', fn: getLabCase_ },
  addLabNote:                { screens: ['nurse', 'doctor', 'lab'], perm: 'lab_view', fn: addLabNote_ },
  updateLabItems:            { screens: ['lab'], fn: updateLabItems_ },
  findLabCases:              { screens: ['nurse', 'lab'], perm: 'lab_view', fn: findLabCases_ },
  confirmLabReceipt:         { screens: ['nurse'], fn: confirmLabReceipt_ },
  getLabStats:               { screens: ['lab'], perm: 'lab_view', fn: getLabStats_ },
  nudgeLab:                  { screens: [], perm: 'lab_view', fn: nudgeLab_ },
  // عُهدة العيادة
  getAssetConfig:            { screens: ['nurse', 'doctor', 'procurement'], perm: 'assets', fn: getAssetConfig_ },
  getClinicAssets:           { screens: ['nurse', 'doctor', 'procurement'], perm: 'assets', fn: getClinicAssets_ },
  getAssetTickets:           { screens: ['nurse', 'doctor', 'procurement'], perm: 'assets', fn: getAssetTickets_ },
  getAssetTicket:            { screens: ['nurse', 'doctor', 'procurement'], perm: 'assets', fn: getAssetTicket_ },
  findAsset:                 { screens: ['procurement'], perm: 'assets', fn: findAsset_ },
  getAssetStats:             { screens: ['procurement'], perm: 'assets', fn: getAssetStats_ },
  reportAsset:               { screens: ['nurse'], fn: reportAsset_ },
  issueAssets:               { screens: ['procurement'], perm: 'users', fn: issueAssets_ },
  setClinicStandard:         { screens: ['procurement'], perm: 'users', fn: setClinicStandard_ },
  updateAsset:               { screens: ['procurement'], perm: 'users', fn: updateAsset_ },
  deleteAsset:               { screens: ['procurement'], perm: 'users', fn: deleteAsset_ },
  updateAssetTicket:         { screens: ['procurement'], fn: updateAssetTicket_ },
  getSparePool:              { screens: ['procurement'], fn: getSparePool_ },
  sparePoolAction:           { screens: ['procurement'], fn: sparePoolAction_ },
  setAssetTicketCost:        { screens: ['procurement'], perm: 'finance', fn: setAssetTicketCost_ },
  nudgeProcurement:          { screens: [], perm: 'monitor', fn: nudgeProcurement_ },
  // البوكسات
  getBoxes:                  { screens: ['procurement'], perm: 'boxes', fn: getBoxes_ },
  requestBoxMove:            { screens: ['procurement'], fn: requestBoxMove_ },
  assignBoxDriver:           { screens: ['procurement'], fn: assignBoxDriver_ },
  getDriverBoard:            { screens: ['driver'], fn: getDriverBoard_ },
  driverPickup:              { screens: ['driver'], fn: driverPickup_ },
  driverDeliver:             { screens: ['driver'], fn: driverDeliver_ },
  reassignShipDriver:        { screens: ['procurement'], fn: reassignShipDriver_ },
  driverScan:                { screens: ['driver'], fn: driverScan_ },
  getDoctorTypes:            { screens: ['procurement'], perm: 'finance', fn: getDoctorTypes_ },
  getFinExportGrants:        { screens: [], perm: 'users', fn: getFinExportGrants_ },
  setFinExportGrant:         { screens: [], perm: 'users', fn: setFinExportGrant_ },
  getShipLabels:             { screens: ['procurement'], fn: getShipLabels_ },
  saveDrivers:               { screens: ['procurement'], fn: saveDrivers_ },
  addBox:                    { screens: ['procurement'], fn: addBox_ },
  backfillBoxes:             { screens: ['procurement'], fn: backfillBoxes_ },
  getFinance:                { screens: [], perm: 'finance', fn: getFinance_ },
  getSettingsAdmin:          { screens: ['lab', 'finance'], perm: 'users', fn: getSettingsAdmin_ },
  saveSettingKeys:           { screens: ['lab', 'finance'], perm: 'users', fn: saveSettingKeys_ },
  saveClinic:                { screens: [], perm: 'users', fn: saveClinic_ },
  saveBranch:                { screens: [], perm: 'users', fn: saveBranch_ },
  deleteClinic:              { screens: [], perm: 'users', fn: deleteClinic_ },
  saveLab:                   { screens: [], perm: 'users', fn: saveLab_ },
  saveLabList:               { screens: [], perm: 'users', fn: saveLabList_ },
  saveSurveyQuestion:        { screens: [], perm: 'users', fn: saveSurveyQuestion_ },
  rotateDriverToken:         { screens: [], perm: 'users', fn: rotateDriverToken_ },
  getDoctorCharges:          { screens: [], perm: 'finance', fn: getDoctorCharges_ },
  setDoctorCharge:           { screens: [], perm: 'finance', fn: setDoctorCharge_ },
  getPriceList:              { screens: [], perm: 'prices_edit', fn: getPriceList_ },
  setItemPrice:              { screens: [], perm: 'prices_edit', fn: setItemPrice_ },
  // إدارة الكتالوج من الموقع (التموين والأدمن)، والأطباء وحساباتهم للأدمن فقط
  getCatalogAdmin:           { screens: ['procurement', 'finance'], perm: 'users', fn: getCatalogAdmin_ },
  saveCatalogItem:           { screens: ['procurement', 'finance'], perm: 'users', fn: saveCatalogItem_ },
  saveCatalogItems:          { screens: ['procurement', 'finance'], perm: 'users', fn: saveCatalogItems_ },
  classifyCatalogItems:      { screens: ['procurement', 'finance'], perm: 'users', fn: classifyCatalogItems_ },
  deleteCatalogItem:         { screens: ['procurement', 'finance'], perm: 'users', fn: deleteCatalogItem_ },
  deleteCatalogItems:        { screens: ['procurement', 'finance'], perm: 'users', fn: deleteCatalogItems_ },
  getDoctorsAdmin:           { screens: [], perm: 'users', fn: getDoctorsAdmin_ },
  saveDoctor:                { screens: [], perm: 'users', fn: saveDoctor_ },
  deleteDoctor:              { screens: [], perm: 'users', fn: deleteDoctor_ },
  saveRole:                  { screens: [], perm: 'users', fn: saveRole_ },
  deleteRole:                { screens: [], perm: 'users', fn: deleteRole_ }
};

/* =====================================================================
 *  أدوات الشيت (قراءة/كتابة بالاسم)
 * ===================================================================== */

let MEMO_ = {};
function resetMemo_() {
  const dirty = MEMO_.dirty; // التبويبات المعدّلة تبقى معلّمة حتى يُرفع إصدار كاشها
  MEMO_ = {};
  if (dirty) MEMO_.dirty = dirty;
}
function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

/* ---------------------------------------------------------------------
 *  كاش القراءة: كل تبويب يُحفظ في CacheService (مقسّماً) مع رقم إصدار.
 *  - استدعاءات القراءة (get… و batch) تقرأ من الكاش: استدعاء واحد بدل 3-4 رحلات للشيت.
 *  - أي كتابة عبر النظام ترفع إصدار التبويب فوراً، وonEdit يرفعه عند التعديل اليدوي.
 *  - عمليات الكتابة تقرأ دائماً من الشيت مباشرة (لا تُبنى كتابة على بيانات قديمة).
 * --------------------------------------------------------------------- */
const READ_CACHE_TTL = 600;      // ثوانٍ — حد أعلى للتغييرات اليدوية البنيوية (إضافة صفوف/أعمدة)
const READ_CACHE_CHUNK = 45000;  // حروف لكل جزء (حد CacheService ‏100KB، والعربي بايتان)
let CACHED_READS_ = false;
const LOOKUP_SHEETS_ = ['Users', 'Roles', 'Clinics', 'Doctors', 'ItemsCatalog', 'Settings', 'Labs', 'LabWorkTypes', 'LabMaterials'];

function cache_() { return CacheService.getScriptCache(); }

function versions_() {
  if (!MEMO_.ver) {
    const keys = Object.keys(SCHEMA).map(function (n) { return 'v:' + n; });
    let got = {};
    try { got = cache_().getAll(keys) || {}; } catch (e) { got = {}; }
    MEMO_.ver = got;
  }
  return MEMO_.ver;
}

/** إبطال كاش تبويب (بعد أي كتابة أو تعديل يدوي) */
function bumpVersion_(name) {
  const v = Utilities.getUuid().slice(0, 8);
  try { cache_().put('v:' + name, v, 21600); } catch (e) { /* الكاش اختياري */ }
  if (MEMO_.ver) MEMO_.ver['v:' + name] = v;
}

function markDirty_(name) {
  invalidate_(name);
  (MEMO_.dirty = MEMO_.dirty || {})[name] = true;
  delete MEMO_.qr; delete MEMO_.reqCounts; delete MEMO_.boxedReqs; // الحسابات المشتقة من الطلبات تُعاد بعد أي كتابة
}

function flushDirty_() {
  const names = Object.keys(MEMO_.dirty || {});
  if (!names.length) return;
  // نضمن وصول الكتابات للشيت قبل إعلان الإصدار الجديد (وإلا قد يُخزَّن محتوى قديم تحته)
  try { SpreadsheetApp.flush(); } catch (e) { /* تجاهل */ }
  // كل الإصدارات الجديدة في رحلة كاش واحدة
  const out = {};
  names.forEach(function (n) { out['v:' + n] = Utilities.getUuid().slice(0, 8); });
  try { cache_().putAll(out, 21600); } catch (e) { /* الكاش اختياري */ }
  if (MEMO_.ver) Object.keys(out).forEach(function (k) { MEMO_.ver[k] = out[k]; });
  MEMO_.dirty = {};
}

function encodeValues_(values) {
  return JSON.stringify(values.map(function (row) {
    return row.map(function (v) { return isDate_(v) ? { d: v.getTime() } : v; });
  }));
}
function decodeValues_(json) {
  return JSON.parse(json).map(function (row) {
    return row.map(function (v) { return v && typeof v === 'object' && 'd' in v ? new Date(v.d) : v; });
  });
}

function cachedValues_(name) {
  const ver = versions_()['v:' + name];
  if (!ver) return null;
  try {
    const cache = cache_();
    // استدعاء واحد: عدد الأجزاء + أول 40 جزءاً (المفاتيح غير الموجودة لا تكلف شيئاً)
    const nKey = 'n:' + name + ':' + ver;
    const keys = [];
    for (let i = 0; i < 40; i++) keys.push('c:' + name + ':' + ver + ':' + i);
    // من الجلب المسبق (خطة الدالة) إن وُجد كاملاً، وإلا رحلة لهذا التبويب
    const pf = MEMO_.pf;
    let parts = pf && pf[nKey] ? pf : null;
    if (parts) {
      const pn = Number(parts[nKey]);
      for (let i = 0; i < pn; i++) if (parts['c:' + name + ':' + ver + ':' + i] === undefined) { parts = null; break; }
    }
    if (!parts) parts = cache.getAll([nKey].concat(keys)) || {};
    const n = Number(parts[nKey]);
    if (!n) return null;
    if (n > 40) {
      const more = [];
      for (let i = 40; i < n; i++) { more.push('c:' + name + ':' + ver + ':' + i); keys.push(more[more.length - 1]); }
      if (more.some(function (k) { return parts[k] === undefined; })) parts = Object.assign({}, parts, cache.getAll(more) || {});
    }
    let json = '';
    for (let i = 0; i < n; i++) { const p = parts[keys[i]]; if (p === undefined || p === null) return null; json += p; }
    (MEMO_.used = MEMO_.used || {})[name] = n;
    return decodeValues_(json);
  } catch (e) { return null; }
}

function storeValues_(name, values) {
  try {
    let ver = versions_()['v:' + name];
    if (!ver) { bumpVersion_(name); ver = versions_()['v:' + name]; }
    const json = encodeValues_(values);
    const out = {};
    let n = 0;
    for (let i = 0; i < json.length; i += READ_CACHE_CHUNK) out['c:' + name + ':' + ver + ':' + (n++)] = json.slice(i, i + READ_CACHE_CHUNK);
    if (n > 200) return; // تبويب ضخم جداً: يُقرأ مباشرة
    out['n:' + name + ':' + ver] = String(n || 1);
    if (!n) out['c:' + name + ':' + ver + ':0'] = '[]';
    cache_().putAll(out, READ_CACHE_TTL);
    (MEMO_.used = MEMO_.used || {})[name] = n || 1;
  } catch (e) { /* الكاش اختياري */ }
}

/** Trigger بسيط: أي تعديل يدوي في الشيت يُبطل كاش ذلك التبويب */
function onEdit(e) {
  try { bumpVersion_(e.range.getSheet().getName()); } catch (err) { /* تجاهل */ }
}

function sheet_(name) {
  const key = 'sh:' + name;
  if (MEMO_[key]) return MEMO_[key];
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (SCHEMA[name]) sh.getRange(1, 1, 1, SCHEMA[name].length).setValues([SCHEMA[name]]).setFontWeight('bold');
  }
  MEMO_[key] = sh;
  return sh;
}

function headerRow_(sh) {
  const lastCol = sh.getLastColumn();
  if (!lastCol) return [];
  return sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
}

/** يضيف الأعمدة الناقصة لصف العناوين (يعدّل values[0] في مكانه) */
function ensureHeaders_(sh, values, required) {
  const headers = (values[0] || []).map(function (h) { return String(h).trim(); });
  while (headers.length && !headers[headers.length - 1]) headers.pop();
  const missing = (required || []).filter(function (h) { return headers.indexOf(h) === -1; });
  if (!missing.length) return false;
  sh.getRange(1, headers.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
  const width = headers.length + missing.length;
  values[0] = headers.concat(missing);
  for (let i = 1; i < values.length; i++) while (values[i].length < width) values[i].push('');
  return true;
}

function sheetValues_(name) {
  const sh = sheet_(name);
  const values = sh.getDataRange().getValues();
  if (values.length === 1 && values[0].every(function (v) { return v === '' || v === null; })) values[0] = [];
  if (ensureHeaders_(sh, values, SCHEMA[name])) markDirty_(name);
  return values;
}

function read_(name) {
  const key = 'rd:' + name;
  if (MEMO_[key]) return MEMO_[key];
  // تبويب كُتب فيه خلال هذا الاستدعاء يُقرأ من الشيت (إصدار الكاش يُرفع في نهاية الاستدعاء).
  // الجداول المرجعية تُقرأ من الكاش حتى داخل القفل (أي كتابة عليها تمر بتحقق setMany_/deleteRow_).
  const useCache = (CACHED_READS_ || LOOKUP_SHEETS_.indexOf(name) !== -1) && !(MEMO_.dirty && MEMO_.dirty[name]);
  let values = useCache ? cachedValues_(name) : null;
  const fromCache = !!values;
  if (!values) {
    values = sheetValues_(name);
    if (useCache) storeValues_(name, values);
  }
  const headers = (values[0] || []).map(function (h) { return String(h).trim(); });
  const col = {};
  headers.forEach(function (h, i) { if (h && !(h in col)) col[h] = i; });
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const o = { _row: i + 1 };
    let empty = true;
    headers.forEach(function (h, j) {
      if (!h) return;
      o[h] = values[i][j];
      if (values[i][j] !== '' && values[i][j] !== null) empty = false;
    });
    if (!empty) rows.push(o);
  }
  const t = { name: name, headers: headers, col: col, rows: rows, cached: fromCache };
  if (!fromCache) MEMO_['hd:' + name] = headers;
  MEMO_[key] = t;
  return t;
}

function invalidate_(name) { delete MEMO_['rd:' + name]; }

function freshTable_(name) {
  const was = CACHED_READS_;
  CACHED_READS_ = false;
  try { invalidate_(name); return read_(name); } finally { CACHED_READS_ = was; }
}

function cellKey_(v) { return isDate_(v) ? 'd' + v.getTime() : String(v === null || v === undefined ? '' : v); }
function sameRow_(a, b, headers) {
  return headers.every(function (h) { return !h || cellKey_(a[h]) === cellKey_(b[h]); });
}

/** يحذف الجداول المقروءة من الكاش من الذاكرة (داخل القفل نقرأ الشيت الحي فقط) */
function dropCachedTables_() {
  Object.keys(MEMO_).forEach(function (k) {
    if (k.indexOf('rd:') === 0 && MEMO_[k] && MEMO_[k].cached && LOOKUP_SHEETS_.indexOf(MEMO_[k].name) === -1) delete MEMO_[k];
  });
}

/** كتابة حقول صف واحد — الأعمدة المتجاورة تُكتب في استدعاء واحد */
function setCells_(t, row, obj) { setMany_(t, [{ row: row, obj: obj }]); }

/**
 * كتابة عدة صفوف دفعة واحدة: الصفوف المتتالية التي تعدّل نفس الأعمدة المتجاورة
 * تُكتب بـ setValues واحد (بدل استدعاء لكل خلية).
 */
function setMany_(t, updates) {
  if (!updates.length) return;
  if (t.cached) {
    // الجدول من الكاش: نتحقق أن كل صف لم يتغيّر في الشيت قبل الكتابة عليه
    const fresh = freshTable_(t.name);
    updates = updates.map(function (u) {
      const fr = fresh.rows.filter(function (r) { return r._row === u.row._row; })[0];
      if (!fr || !sameRow_(fr, u.row, t.headers)) throw new Error('ERR_CONFLICT');
      Object.keys(u.obj).forEach(function (k) { u.row[k] = u.obj[k]; });
      return { row: fr, obj: u.obj };
    });
    t = fresh;
  }
  const sh = sheet_(t.name);
  updates.forEach(function (u) { Object.keys(u.obj).forEach(function (k) { u.row[k] = u.obj[k]; }); });
  const groups = {};
  updates.forEach(function (u) {
    const cols = Object.keys(u.obj).map(function (k) {
      if (!(k in t.col)) throw new Error('ERR_NO_COLUMN:' + k);
      return t.col[k] + 1;
    }).sort(function (a, b) { return a - b; });
    // أعمدة متجاورة فقط
    let start = 0;
    for (let i = 1; i <= cols.length; i++) {
      if (i === cols.length || cols[i] !== cols[i - 1] + 1) {
        const key = cols[start] + '-' + cols[i - 1];
        (groups[key] = groups[key] || []).push(u.row);
        start = i;
      }
    }
  });
  Object.keys(groups).forEach(function (key) {
    const c0 = Number(key.split('-')[0]), c1 = Number(key.split('-')[1]);
    const hs = t.headers.slice(c0 - 1, c1);
    const rows = groups[key].slice().sort(function (a, b) { return a._row - b._row; });
    let start = 0;
    for (let i = 1; i <= rows.length; i++) {
      if (i === rows.length || rows[i]._row !== rows[i - 1]._row + 1) {
        const block = rows.slice(start, i).map(function (r) { return hs.map(function (h) { return r[h] === undefined ? '' : r[h]; }); });
        sh.getRange(rows[start]._row, c0, block.length, c1 - c0 + 1).setValues(block);
        start = i;
      }
    }
  });
  (MEMO_.dirty = MEMO_.dirty || {})[t.name] = true;
}

function deleteRow_(t, row) {
  if (t.cached) {
    const fr = freshTable_(t.name).rows.filter(function (r) { return r._row === row._row; })[0];
    if (!fr || !sameRow_(fr, row, t.headers)) throw new Error('ERR_CONFLICT');
  }
  sheet_(t.name).deleteRow(row._row);
  markDirty_(t.name);
}

function append_(name, obj) {
  const sh = sheet_(name);
  let headers = MEMO_['hd:' + name];
  if (!headers) {
    const vals = [headerRow_(sh)];
    ensureHeaders_(sh, vals, SCHEMA[name]);
    headers = MEMO_['hd:' + name] = vals[0];
  }
  sh.appendRow(headers.map(function (h) { return Object.prototype.hasOwnProperty.call(obj, h) ? obj[h] : ''; }));
  markDirty_(name);
}

/** نص من المستخدم: تنظيف + منع حقن الصيغ داخل الشيت */
function clean_(s, max) {
  s = String(s === null || s === undefined ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
  if (max && s.length > max) s = s.slice(0, max);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}
function str_(v) {
  if (typeof v === 'string') return v.trim();
  return v === null || v === undefined ? '' : String(v).trim();
}
function isDate_(v) {
  return v !== null && typeof v === 'object' && (v instanceof Date || Object.prototype.toString.call(v) === '[object Date]');
}
function toMs_(v) {
  if (!v) return 0;
  const d = isDate_(v) ? v : new Date(v);
  const ms = d.getTime();
  return isNaN(ms) ? 0 : ms;
}
/** 'yyyy-MM-dd' بتوقيت الرياض بحساب مباشر (UTC+3 ثابت بلا توقيت صيفي) — أسرع بكثير من Utilities.formatDate في الحلقات */
function riyadh_(ms) { return new Date(ms + 3 * 36e5).toISOString().slice(0, 10); }

function monthOf_(v) {
  const ms = toMs_(v);
  return ms ? riyadh_(ms).slice(0, 7) : '';
}
function round1_(n) { return Math.round(n * 10) / 10; }
function round2_(n) { return Math.round(n * 100) / 100; }

/** يحوّل كل التواريخ لنصوص ISO (google.script.run لا يقبل Date كقيمة مرجعة) */
function sanitize_(v) {
  if (v === null || typeof v !== 'object') return v;
  if (isDate_(v)) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (Array.isArray(v)) {
    const a = new Array(v.length);
    for (let i = 0; i < v.length; i++) a[i] = sanitize_(v[i]);
    return a;
  }
  const o = {};
  for (const k in v) {
    if (Object.prototype.hasOwnProperty.call(v, k) && k.charAt(0) !== '_') o[k] = sanitize_(v[k]);
  }
  return o;
}

/** قراءة من الكاش داخل عملية كتابة (للتحقق المبدئي فقط — لا يُبنى عليها أي كتابة) */
function cachedRead_(fn) {
  const was = CACHED_READS_;
  CACHED_READS_ = true;
  try { return fn(); } finally { CACHED_READS_ = was; resetMemo_(); }
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  // ضغط كتابة عالٍ: إن لم يتوفر القفل خلال 28 ثانية نرجع «مشغول» بدون أي كتابة (الواجهة تعيد المحاولة تلقائياً)
  if (!lock.tryLock(28000)) throw new Error('ERR_BUSY');
  const cached = CACHED_READS_;
  CACHED_READS_ = false;
  dropCachedTables_();
  try { return fn(); } finally { flushDirty_(); CACHED_READS_ = cached; lock.releaseLock(); }
}

/**
 * حجز رقم تسلسلي يومي (REQ-yyMMdd-NNN / LAB-…) بقفل قصير جداً ومنفصل عن قفل الكتابة العام:
 * العدّاد في Script Properties (فوري ومتسق)، فرفع الطلبات لا ينتظر عمليات التموين والطبيب ولا يعطّلها.
 * مع الحجز نفسه يُسجَّل مفتاح المسودة (clientKey) وبصمة الطلب — حماية من التكرار حتى مع الإرسال المتزامن.
 * scanMax(prefix): أعلى رقم موجود في الشيت لهذا اليوم (يُقرأ مرة واحدة يومياً عند أول حجز).
 * guard(): يُستدعى داخل القفل؛ إن أعاد قيمة فهي طلب مكرر ولا يُحجز رقم.
 */
function reserveId_(base, scanMax, guard) {
  const lock = LockService.getDocumentLock() || LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('ERR_BUSY');
  try {
    const dup = guard ? guard() : null;
    if (dup) return { duplicate: true, id: dup };
    const day = Utilities.formatDate(new Date(), TZ, 'yyMMdd');
    const prefix = base + day + '-';
    const props = PropertiesService.getScriptProperties();
    const key = 'seq:' + base + day;
    let n = Number(props.getProperty(key));
    if (!n) {
      n = scanMax(prefix);
      // تنظيف عدّادات الأيام السابقة
      props.getKeys().forEach(function (k) { if (k.indexOf('seq:' + base) === 0 && k !== key) props.deleteProperty(k); });
    }
    n += 1;
    props.setProperty(key, String(n));
    const tail = String(n);
    return { duplicate: false, id: prefix + (tail.length < 3 ? ('00' + tail).slice(-3) : tail) };
  } finally { lock.releaseLock(); }
}
function maxSeq_(rows, col, prefix) {
  let max = 0;
  rows.forEach(function (r) { const id = str_(r[col]); if (id.indexOf(prefix) === 0) max = Math.max(max, Number(id.slice(prefix.length)) || 0); });
  return max;
}

/** من غيّر كل حالة ومتى (من سجل «تغيير الحالة: من ← إلى») — { requestId: { status: {by, at} , _last: {status, by, at} } } */
function statusByIndex_() {
  if (MEMO_.stBy) return MEMO_.stBy;
  const out = {};
  read_('Log').rows.forEach(function (r) {
    const m = /^تغيير الحالة: .+? ← ([^(]+?)\s*(?:\(|$)/.exec(str_(r.Action));
    const id = str_(r.RequestID), by = str_(r.User);
    if (!m || !id || !by) return;
    const o = out[id] || (out[id] = {}), st = m[1].trim(), at = r.Timestamp;
    o[st] = { by: by, at: at };
    if (!o._last || toMs_(at) >= toMs_(o._last.at)) o._last = { status: st, by: by, at: at };
  });
  return (MEMO_.stBy = out);
}
function logAction_(requestId, action, user) {
  append_('Log', { Timestamp: new Date(), RequestID: requestId, Action: action, User: user });
}

/* =====================================================================
 *  المصادقة والجلسات
 * ===================================================================== */

function hashPassword_(pw, salt) {
  salt = salt || Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + pw, Utilities.Charset.UTF_8);
  const hex = bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  return 'h1$' + salt + '$' + hex;
}

function verifyPassword_(stored, pw) {
  stored = String(stored);
  if (stored.indexOf('h1$') === 0) {
    const salt = stored.split('$')[1];
    return hashPassword_(pw, salt) === stored;
  }
  return stored !== '' && latinDigits_(stored).trim() === latinDigits_(pw).trim(); // كلمات سر قديمة نصية
}

/**
 * الهاوس كيبر: نفس شاشات الممرضة وآليتها (طلب جديد / طلباتي / الاستلام)، وطلباتها تظهر في حسابها فقط،
 * لكن الذي يعتمد طلبها مدير فرعها بدل الطبيب.
 */
function asHousekeeper_(user) {
  if (user.screen !== 'housekeeper') return user;
  user.screen = 'nurse'; user.hk = true;
  user.hkBranch = userBranch_(user); // فرعها المحدد من الأدمن: طلباتها لهذا الفرع فقط ويعتمدها مديره
  return user;
}
/* طلب الهاوس كيبر لفرع كامل (لا لعيادة): يُسجَّل بهذا الاسم مكان العيادة */
const HK_PLACE_ = 'هاوس كيبر';
function roleScreen_(roleName) {
  roleName = str_(roleName);
  const r = getRoles_().filter(function (x) { return x.name === roleName; })[0];
  if (r && SCREENS.indexOf(r.screen) !== -1) return r.screen;
  const d = DEFAULT_ROLES.filter(function (x) { return x[0] === roleName; })[0];
  if (!d && roleName === 'سواق') return 'driver'; // الاسم القديم لدور «نقل» قبل إعادة التسمية
  return d ? d[1] : '';
}

/** أرقام عربية/فارسية → لاتينية (لوحة المفاتيح العربية تكتب ١٢٣٤ بدل 1234) */
function latinDigits_(s) {
  return String(s).replace(/[\u0660-\u0669]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); })
    .replace(/[\u06F0-\u06F9]/g, function (d) { return String(d.charCodeAt(0) - 0x06F0); });
}
/** مفتاح مقارنة اسم الدخول: بدون فرق حروف كبيرة/صغيرة أو مسافات زائدة أو أحرف خفية */
function loginKey_(s) {
  return latinDigits_(String(s || '')).replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * preload (اختياري) = { screen: [[fn, args], ...] } — قراءات الشاشة الأولى تُنفَّذ مع الدخول
 * فتفتح الصفحة ببياناتها بدون رحلة ثانية للخادم.
 */
function login_(name, password, preload) {
  name = str_(name);
  password = String(password || '');
  if (!name || !password) throw new Error('ERR_LOGIN_EMPTY');
  const key = loginKey_(name);
  const cache = CacheService.getScriptCache();
  const failKey = 'lf:' + key;
  const fails = Number(preGet_(failKey) || 0);
  if (fails >= LOGIN_MAX_FAILS) throw new Error('ERR_LOGIN_LOCKED');

  const t = read_('Users');
  const rows = t.rows.filter(function (r) { return str_(r.Name) && loginKey_(r.Name) === key; });
  const row = rows.filter(function (r) { return str_(r.Name) === name; })[0] || rows[0];
  // نجرب الرقم كما كُتب، ثم بعد تحويل الأرقام العربية وحذف المسافات الطرفية
  const candidates = [password, latinDigits_(password).trim()].filter(function (p, i, a) { return p && a.indexOf(p) === i; });
  const matched = row && candidates.filter(function (p) { return verifyPassword_(row.Password, p); })[0];
  if (!matched) {
    cache.put(failKey, String(fails + 1), LOGIN_LOCK_SECONDS);
    return { success: false };
  }
  cache.remove(failKey);
  // ترقية كلمة السر النصية القديمة إلى مشفّرة
  if (String(row.Password).indexOf('h1$') !== 0) {
    try {
      withLock_(function () {
        const fr = read_('Users').rows.filter(function (r) { return r._row === row._row && String(r.Password) === String(row.Password); })[0];
        if (fr) setCells_(read_('Users'), fr, { Password: hashPassword_(latinDigits_(matched).trim()) });
      });
    } catch (e) { console.error(e); } // الترقية تحسين فقط — لا تمنع الدخول
  }

  migrateRoles_();
  const screen = roleScreen_(row.Role);
  if (!screen) throw new Error('ERR_ROLE_UNMAPPED');
  const user = {
    name: str_(row.Name), role: str_(row.Role), clinic: str_(row.Clinic),
    email: str_(row.Email), screen: screen
  };
  asHousekeeper_(user);
  const token = Utilities.getUuid() + Utilities.getUuid().replace(/-/g, '');
  cache.put('s:' + token, JSON.stringify(Object.assign({ _at: Date.now() }, user)), SESSION_TTL);
  user.perms = permsOf_(user);
  applyScope_(user);
  const out = { success: true, token: token, user: user, config: getConfig_(user) };
  const calls = preload && typeof preload === 'object' ? preload[user.screen] : null;
  if (Array.isArray(calls) && calls.length && calls.length <= BATCH_MAX) out.preload = runBatch_(user, calls);
  return out;
}

function logout_(token) {
  if (token) CacheService.getScriptCache().remove('s:' + token);
}

function session_(token) {
  if (!token) throw new Error('ERR_SESSION');
  const cache = CacheService.getScriptCache();
  const raw = preGet_('s:' + token);
  if (!raw) throw new Error('ERR_SESSION');
  const user = JSON.parse(raw);
  // عيادات المستخدم ودوره وإيميله من تبويب المستخدمين في كل طلب: تعديل الأدمن (مثل عيادات الممرضة) ينعكس فوراً بدون إعادة دخول
  const row = read_('Users').rows.filter(function (r) { return str_(r.Name) === user.name; })[0];
  if (row) { user.clinic = str_(row.Clinic); user.email = str_(row.Email); if (str_(row.Role)) user.role = str_(row.Role); }
  // الدور وصلاحياته تُقرأ في كل طلب: تعديل الأدمن لدور ينعكس فوراً بدون إعادة دخول
  const sc = roleScreen_(user.role);
  if (!sc) throw new Error('ERR_SESSION');
  user.screen = sc;
  asHousekeeper_(user);
  user.perms = permsOf_(user);
  applyScope_(user);
  // تمديد الجلسة مع النشاط — مرة كل 20 دقيقة تكفي (توفّر رحلة كاش في كل طلب)
  if (!(Date.now() - (user._at || 0) < 20 * 60 * 1000)) {
    user._at = Date.now();
    cache.put('s:' + token, JSON.stringify(user), SESSION_TTL);
  }
  return user;
}

/* =====================================================================
 *  تتبع البوكسات
 *  - بوكس ثابت لكل طبيب (أو للعيادة في «مستهلكات عيادة») برقم BOX-### ورمز سري داخل ستيكر QR.
 *  - «إرسال» من التموين يحمّل الشحنة في بوكس صاحبها ← «جاهز للنقل» ووجهته فرع الطلب، ويظهر في الشحنات (السواق).
 *  - السواق يمسح الـ QR (بدون حساب): يختار مكان التسليم، يصوّر البوكس، ويضغط «تسليم» ← الشحنة «وصلت الفرع» وتُبلَّغ الممرضة.
 *  - الممرضة تستلم كالمعتاد (الكميات والتوقيع)؛ البوكس يبقى مكانه فارغاً. التموين يطلب نقله متى احتاجه (يظهر في الشحنات (السواق)).
 * ===================================================================== */
const BX_ST = { EMPTY: 'فارغ', READY: 'جاهز للنقل', MOVE: 'مطلوب نقله', DELIVERED: 'وصل الفرع' };
const BOX_HOME = 'التموين';
function boxLoads_(v) { return str_(v).split(',').map(function (x) { return x.trim(); }).filter(String); }
function mapBox_(r) {
  return { id: str_(r.BoxID), owner: str_(r.Owner), branch: str_(r.Branch), location: str_(r.Location) || BOX_HOME, status: str_(r.Status) || BX_ST.EMPTY,
    loads: boxLoads_(r.Loads), destination: str_(r.Destination), loadedAt: r.LoadedAt, updatedAt: r.UpdatedAt, updatedBy: str_(r.UpdatedBy),
    photo: str_(r.Photo), notes: str_(r.Notes), driver: str_(r.Driver), pickedBy: str_(r.PickedBy), pickedAt: r.PickedAt || '' };
}
/** حقول «مع السواق» تُمسح عند انتهاء الرحلة (تسليم / تفريغ / تحميل جديد) */
const BOX_TRIP_CLEAR_ = { Driver: '', PickedBy: '', PickedAt: '' };
function newToken_() { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 32); }
function boxOwnerOf_(req) { return str_(req.doctor) || str_(req.clinic); }
/** صاحب البوكس وفرعه للإرسال: من الطلب، ويمكن للتموين تغييرهما (طبيب آخر، التعقيم، الفرز، عيادة…) */
function boxPick_(req, pick) {
  pick = pick || {};
  const owner = clean_(pick.owner, 120) || boxOwnerOf_(req);
  const branch = str_(pick.branch) || str_(req.branch) || clinicBranch_(req.clinic);
  if (pick.branch && getBranches_().indexOf(branch) === -1) throw new Error('ERR_BAD_PLACE');
  return { owner: owner, branch: branch, driver: clean_(pick.driver, 60) };
}
/** بوكس واحد لكل (صاحب + فرع): نفس الطبيب في فرع آخر = بوكس آخر. البوكس القديم بلا فرع يُعتمد لأول فرع يُرسل له */
function findBox_(rows, owner, branch) {
  const mine = rows.filter(function (r) { return str_(r.BoxID) && str_(r.Owner) === owner; });
  return mine.filter(function (r) { return str_(r.Branch) === str_(branch); })[0] ||
    (branch ? mine.filter(function (r) { return !str_(r.Branch); })[0] : null) || null;
}
function nextBoxId_(rows) {
  let n = 0;
  rows.forEach(function (r) { const m = /^BOX-(\d+)$/.exec(str_(r.BoxID)); if (m) n = Math.max(n, Number(m[1])); });
  return 'BOX-' + String(n + 1).padStart(3, '0');
}
/** بوكس صاحب الطلب في فرع (يُنشأ تلقائياً أول مرة) — داخل القفل */
function ensureBox_(owner, user, branch, location) {
  owner = str_(owner); branch = str_(branch);
  if (!owner) return null;
  const t = read_('Boxes');
  const have = findBox_(t.rows, owner, branch);
  if (have) {
    if (branch && !str_(have.Branch)) setMany_(t, [{ row: have, obj: { Branch: branch } }]);
    return have;
  }
  const id = nextBoxId_(t.rows);
  append_('Boxes', { BoxID: id, Owner: owner, Branch: branch, Token: newToken_(), Location: location || BOX_HOME, Status: BX_ST.EMPTY, UpdatedAt: new Date(), UpdatedBy: user ? user.name : '' });
  return read_('Boxes').rows.filter(function (r) { return str_(r.BoxID) === id; })[0];
}
function addBoxMove_(box, from, to, action, by, photo, requestId, batch, clientKey, extra) {
  if (extra) tableWithCols_('BoxMoves');
  append_('BoxMoves', Object.assign({ Timestamp: new Date(), BoxID: str_(box.BoxID), Owner: str_(box.Owner), From: from, To: to, Action: action, By: by,
    Photo: photo || '', RequestID: requestId || '', Batch: batch || '', ClientKey: clientKey || '' }, extra || {}));
}
/** تحميل شحنة في البوكس (من writeShipment_ داخل القفل) — بوكس جديد يُكتب محمّلاً في سطر واحد */
function loadBox_(req, batch, user, now, pick, quiet) {
  const bp = boxPick_(req, pick);
  const owner = bp.owner, dest = bp.branch;
  if (!owner) return;
  const key = req.id + '#' + batch;
  const t = tableWithCols_('Boxes');
  let row = findBox_(t.rows, owner, dest);
  let from = BOX_HOME;
  if (row) {
    from = str_(row.Location) || BOX_HOME;
    const loads = boxLoads_(row.Loads);
    if (loads.indexOf(key) === -1) loads.push(key);
    // تحميل جديد = البوكس في التموين: يستلمه السواق من جديد (التوزيع على سواق يبقى إن كان قبل الاستلام)
    const keep = str_(row.PickedBy) ? BOX_TRIP_CLEAR_ : { PickedBy: '', PickedAt: '' };
    const drv = bp.driver ? { Driver: bp.driver } : {};
    setMany_(t, [{ row: row, obj: Object.assign({ Branch: dest, Location: BOX_HOME, Status: BX_ST.READY, Loads: loads.join(','), Destination: dest, LoadedAt: now, UpdatedAt: now, UpdatedBy: user.name }, keep, drv) }]);
  } else {
    row = { BoxID: nextBoxId_(t.rows), Owner: owner };
    append_('Boxes', { BoxID: row.BoxID, Owner: owner, Branch: dest, Token: newToken_(), Location: BOX_HOME, Status: BX_ST.READY, Loads: key, Destination: dest, LoadedAt: now, UpdatedAt: now, UpdatedBy: user.name, Driver: bp.driver || '' });
  }
  if (bp.driver) {
    addBoxMove_(row, BOX_HOME, dest, 'توزيع على السواق', user.name + ' ← ' + bp.driver, '', req.id, batch, '', { Driver: bp.driver });
    if (driverNames_().indexOf(bp.driver) === -1) writeDrivers_(driverNamesSaved_().concat([bp.driver]), user); // اسم حر يُحفظ للمرات القادمة
  }
  addBoxMove_(row, from, BOX_HOME, 'تحميل', user.name, '', req.id, batch);
  if (quiet) return;
  // تنبيه السواق بالإيميل (اختياري من Settings ← DriverEmail)
  const mail = str_(getSetting_('DriverEmail', ''));
  if (mail && notifyOn_('driver')) sendMail_(mail, 'بوكس جاهز للنقل: ' + str_(row.BoxID) + ' (' + owner + ') إلى ' + dest,
    'بوكس ' + owner + ' (' + str_(row.BoxID) + ') جاهز في التموين — التوصيل إلى فرع ' + dest + '.\nامسح الـ QR على البوكس عند التسليم.');
}
/** إخراج شحنة من البوكس (استلام الممرضة أو إلغاء الشحنة) — داخل القفل */
function unloadBox_(requestId, batch, by, why) {
  const t = tableWithCols_('Boxes');
  const key = str_(requestId) + '#' + batch;
  const row = t.rows.filter(function (r) { return boxLoads_(r.Loads).indexOf(key) !== -1; })[0];
  if (!row) return;
  const loads = boxLoads_(row.Loads).filter(function (k) { return k !== key; });
  const st = str_(row.Status);
  const status = loads.length ? st : (st === BX_ST.READY || st === BX_ST.DELIVERED ? BX_ST.EMPTY : st);
  setMany_(t, [{ row: row, obj: Object.assign({ Loads: loads.join(','), Status: status, Destination: loads.length || status === BX_ST.MOVE ? str_(row.Destination) : '', UpdatedAt: new Date(), UpdatedBy: by },
    status === BX_ST.EMPTY ? BOX_TRIP_CLEAR_ : {}) }]);
  addBoxMove_(row, str_(row.Location), str_(row.Location), why, by, '', requestId, batch);
}
/** مواقع التسليم المسموحة: الفروع + التموين */
function boxPlaces_() { return [BOX_HOME].concat(getBranches_()); }
let DRIVER_USER_ = null; // حساب السواق المسجّل دخوله: الصلاحية من الحساب لا من رمز الرابط
function boxByToken_(p) {
  p = p || {};
  const id = str_(p.box), k = str_(p.k);
  const row = read_('Boxes').rows.filter(function (r) { return str_(r.BoxID) === id; })[0];
  if (DRIVER_USER_) { if (!row) throw new Error('ERR_NOT_FOUND'); return row; }
  if (!row || !k || str_(row.Token) !== k) throw new Error('ERR_BAD_LINK');
  return row;
}
function loadsInfo_(loads) {
  const want = {};
  loads.forEach(function (k) { want[k.split('#')[0]] = true; });
  const reqs = {};
  read_('Requests').rows.forEach(function (r) { if (want[str_(r.RequestID)]) reqs[str_(r.RequestID)] = r; });
  return loads.map(function (k) {
    const id = k.split('#')[0], r = reqs[id];
    return { request: id, batch: Number(k.split('#')[1]) || 0, clinic: r ? str_(r.Clinic) : '', branch: r ? reqBranch_(r) : '', nurse: r ? str_(r.Nurse) : '', type: r ? str_(r.Type) : '' };
  });
}
/** لمن يُسلَّم البوكس: الممرضة (رافعة الطلب) وعيادتها، بدون تكرار — يظهر للسواق في المهام وعند مسح الـ QR */
function boxRecipients_(info) {
  const seen = {}, out = [];
  info.forEach(function (l) { const k = l.nurse + '|' + l.clinic; if (l.nurse && !seen[k]) { seen[k] = true; out.push({ nurse: l.nurse, clinic: l.clinic }); } });
  return out;
}
/** للبوكس مهمة توصيل الآن؟ (محمّل بشحنة أو طلب التموين نقله) — غير ذلك فقد سُلِّم ولا يُسلَّم مرة ثانية */
function boxPending_(b) { return b.status === BX_ST.READY || b.status === BX_ST.MOVE; }
/** صفحة السواق: بيانات البوكس فقط (بدون أسعار أو أصناف) + آخر تسليم */
function boxInfo_(p) {
  const row = boxByToken_(p);
  const b = mapBox_(row);
  const last = read_('BoxMoves').rows.filter(function (m) { return str_(m.BoxID) === b.id && (str_(m.Action) === 'تسليم' || str_(m.Action) === 'نقل'); }).pop();
  const loads = loadsInfo_(b.loads);
  return { id: b.id, owner: b.owner, branch: b.branch, location: b.location, status: b.status, destination: b.destination,
    loads: loads, to: boxRecipients_(loads), places: boxPlaces_(), pending: boxPending_(b), driver: b.driver, pickedBy: b.pickedBy, pickedAt: b.pickedAt, drivers: driverNames_(),
    last: last ? { to: str_(last.To), at: last.Timestamp, by: str_(last.By) } : null };
}
/** «تسليم»: مكان التسليم + صورة البوكس + اسم السواق */
function boxDeliver_(p) {
  p = p || {};
  const to = str_(p.to), clientKey = str_(p.clientKey).slice(0, 64);
  if (boxPlaces_().indexOf(to) === -1) throw new Error('ERR_BAD_PLACE');
  const pre = boxByToken_(p);
  // من سلّم = من استلم الطلبية من التموين («مع السواق») — لا تسليم بدون استلام مسبق باسم السواق
  let driver = str_(pre.PickedBy);
  if (clientKey) {
    const dup = read_('BoxMoves').rows.filter(function (r) { return str_(r.ClientKey) === clientKey && str_(r.BoxID) === str_(pre.BoxID); })[0];
    if (dup) return { ok: true, duplicate: true, box: boxInfo_(p) };
  }
  if (!boxPending_(mapBox_(pre))) throw new Error('ERR_BOX_DELIVERED');
  if (!driver) throw new Error('ERR_NOT_PICKED');
  if (to === (str_(pre.Location) || BOX_HOME)) throw new Error('ERR_SAME_PLACE');
  if (!p.photo) throw new Error('ERR_PHOTO_REQUIRED');
  const photo = saveLabPhoto_(str_(pre.BoxID) + '-' + Date.now(), p.photo);
  let notify = [];
  withLock_(function () {
    resetMemo_();
    const row = boxByToken_(p);
    const b = mapBox_(row);
    // سُلِّم للتو من جوال آخر (نفس الـ QR مرتين): لا تسليم مكرر
    if (!boxPending_(b)) throw new Error('ERR_BOX_DELIVERED');
    if (!b.pickedBy) throw new Error('ERR_NOT_PICKED');
    if (DRIVER_USER_ && b.pickedBy !== DRIVER_USER_.name) throw new Error('ERR_NOT_YOUR_BOX');
    driver = b.pickedBy;
    // البوكس موجود أصلاً في هذا المكان: لا تسليم مكرر
    if (to === b.location) throw new Error('ERR_SAME_PLACE');
    const now = new Date();
    const atBranch = to !== BOX_HOME;
    const status = b.loads.length ? (atBranch ? BX_ST.DELIVERED : BX_ST.READY) : BX_ST.EMPTY;
    setMany_(tableWithCols_('Boxes'), [{ row: row, obj: Object.assign({ Location: to, Status: status, Destination: status === BX_ST.READY ? b.destination : '', UpdatedAt: now, UpdatedBy: driver + ' (سواق)', Photo: photo }, BOX_TRIP_CLEAR_) }]);
    const info = loadsInfo_(b.loads);
    if (b.loads.length) {
      info.forEach(function (l) {
        addBoxMove_(row, b.location, to, 'تسليم', driver, photo, l.request, l.batch, clientKey);
        if (atBranch) {
          logAction_(l.request, 'وصل بوكس ' + b.owner + ' (' + b.id + ') فرع ' + to + ' — الشحنة ' + l.batch + ' — السواق ' + driver, driver);
          append_('Comments', { Timestamp: now, RequestID: l.request, Author: driver, Role: 'سواق', Message: '📦 وصل البوكس ' + b.id + ' إلى فرع ' + to + (clean_(p.spot, 120) ? ' — المكان: ' + clean_(p.spot, 120) : '') + ' (الشحنة ' + l.batch + ') — بانتظار الاستلام' });
          notify.push(l);
        }
      });
    } else addBoxMove_(row, b.location, to, 'نقل', driver, photo, '', '', clientKey);
  });
  // إبلاغ الممرضة بوصول البوكس
  const reqs = {};
  read_('Requests').rows.forEach(function (r) { reqs[str_(r.RequestID)] = r; });
  notify.forEach(function (l) {
    const r = reqs[l.request];
    nk_('box_arrived'); if (r && str_(r.Nurse)) notifyUser_(str_(r.Nurse), 'وصل بوكس طلبك ' + l.request + ' إلى فرع ' + to + ' · Box arrived, check and sign', mailMsg_({ order: ['en', 'ar'], id: l.request, req: mapRequest_(r), step: 4,
      en: { title: 'Your box reached the ' + to + ' branch', lead: 'Box ' + str_(pre.BoxID) + ' (shipment ' + l.batch + ') was delivered by ' + driver + '.',
        action: 'Check the items, enter what you received, reject anything that does not match (with a photo), then sign.', btn: 'Open receipt', foot: 'You received this because you raised the request. Automatic message, please do not reply.' },
      ar: { title: 'وصل بوكس طلبك إلى فرع ' + to, lead: 'سلّم السواق ' + driver + ' البوكس ' + str_(pre.BoxID) + ' (الشحنة ' + l.batch + ').',
        action: 'افحصي الأصناف، اكتبي الكمية المستلمة، ارفضي أي صنف غير مطابق مع صورة، ثم وقّعي.', btn: 'افتح الاستلام', foot: 'وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' } }));
    // للمتابعة: الطبيب ومدير التشغيل وإدارة الفرع — الطلب في الفرع بانتظار استلام الممرضة
    if (!r) return;
    const br = l.branch || to, doc = str_(r.Doctor), docAcc = doc ? doctorAccounts_()[doc] : '';
    nk_('arrived_watch');
    notifyNames_([docAcc].concat(opsManagers_(), branchManagers_(br)), 'وصل الطلب ' + l.request + ' إلى فرع ' + br + ' · Request arrived at the branch', mailMsg_({ order: ['ar', 'en'], id: l.request, req: mapRequest_(r), step: 4,
      ar: { title: 'وصل الطلب إلى فرع ' + br, lead: 'سلّم السواق ' + driver + ' البوكس ' + str_(pre.BoxID) + ' (الشحنة ' + l.batch + ')، والطلب بانتظار استلام الممرضة ' + str_(r.Nurse) + ' وتوقيعها.',
        btn: 'افتح الطلب', foot: 'وصلك هذا للمتابعة (الطبيب / التشغيل / إدارة الفرع). لا يحتاج منك إجراء.' },
      en: { title: 'The request reached the ' + br + ' branch', lead: 'Driver ' + driver + ' delivered box ' + str_(pre.BoxID) + ' (shipment ' + l.batch + '). It is waiting for nurse ' + str_(r.Nurse) + ' to receive and sign.',
        btn: 'Open request', foot: 'Sent for follow-up (doctor / operations / branch management). No action needed.' } }));
  });
  return { ok: true, box: boxInfo_(p) };
}
/* =====================================================================
 *  حساب السواق (دور «سواق»): بديل صفحات الرابط — يرى الشحنات المحمّلة ووجهتها ولمن تُسلَّم (بدون أصناف أو أسعار)،
 *  «استلمت من التموين» ← في الطريق، ثم «وصل الفرع» بصورة إلزامية للمكان بالضبط (+ وصف المكان اختياري)
 *  يرى: المسندة له + غير المسندة لأحد · المسندة لسواق آخر لا تظهر
 * ===================================================================== */
const DRIVER_ROLE_ = 'نقل', DRIVER_ROLE_OLD_ = 'سواق';
function ensureDriverRole_() {
  const t = read_('Roles');
  // اسم الدور «نقل» بدل «سواق»: إعادة تسمية الدور والحسابات المسجلة عليه (مرة واحدة)
  const old = t.rows.filter(function (r) { return str_(r.RoleName) === DRIVER_ROLE_OLD_ && str_(r.Screen) === 'driver'; })[0];
  const has = t.rows.some(function (r) { return str_(r.RoleName) === DRIVER_ROLE_ && str_(r.Screen) === 'driver'; });
  if (old && !has) setMany_(t, [{ row: old, obj: { RoleName: DRIVER_ROLE_ } }]);
  const u = read_('Users'), ups = u.rows.filter(function (r) { return str_(r.Role) === DRIVER_ROLE_OLD_; }).map(function (r) { return { row: r, obj: { Role: DRIVER_ROLE_ } }; });
  if (ups.length) setMany_(u, ups);
  if (!old && !has && !t.rows.some(function (r) { return str_(r.Screen) === 'driver'; })) append_('Roles', { RoleName: DRIVER_ROLE_, Screen: 'driver' });
}
/**
 * مهام النقل لكل شحنة (طلب#شحنة) — البوكس داخلي للتموين فقط، السواق يرى الطلب نفسه:
 * المحمّلة في بوكس، لم تصل الفرع، ولم تُستلم، والطلب غير ملغي/مستلم. السواق المسند = المختار عند الإرسال (أو توزيع البوكس من التموين)
 */
const SHIP_REASSIGN_ = 'إعادة إسناد';
/** السواق المسند لكل شحنة (آخر توزيع أو إعادة إسناد) + سجل الإسناد بالترتيب: { key: { driver, history:[{at,by,from,to,reason}] } } */
function shipAssignIndex_() {
  if (MEMO_.sasg) return MEMO_.sasg;
  const out = {};
  read_('BoxMoves').rows.forEach(function (m) {
    const a = str_(m.Action);
    if (!str_(m.RequestID) || (a !== 'توزيع على السواق' && a !== SHIP_REASSIGN_)) return;
    if (a === 'توزيع على السواق' && !str_(m.Driver)) return;
    const k = str_(m.RequestID) + '#' + Number(m.Batch), x = out[k] || (out[k] = { driver: '', history: [] });
    x.history.push({ at: m.Timestamp, by: str_(m.By).split(' ← ')[0], from: x.driver, to: str_(m.Driver), reason: str_(m.Note), action: a });
    x.driver = str_(m.Driver);
  });
  return (MEMO_.sasg = out);
}
/** رقم قصير كبير للملصق: آخر جزء من رقم الطلب (001) + رقم الشحنة إن وُجدت أكثر من واحدة (001/2) */
function shipCode_(request, batch) { const p = str_(request).split('-'); return p[p.length - 1] + (Number(batch) > 1 ? '/' + Number(batch) : ''); }
/** مفتاح الشحنة من الملصق: «REQ-…-001_2» أو «REQ-…-001#2» أو رقم الطلب وحده (الشحنة 1) */
function shipKeyOf_(v) {
  v = str_(v).replace(/\s+/g, '');
  const m = /^(.+?)[_#](\d+)$/.exec(v);
  return m ? m[1] + '#' + Number(m[2]) : v ? v + '#1' : '';
}
function shipTasks_() {
  const dl = deliveriesIndex_(), pk = pickupsIndex_(), ai = shipAssignIndex_(), asg = {};
  Object.keys(ai).forEach(function (k) { if (ai[k].history.length) asg[k] = ai[k].driver; });
  const reqs = {};
  read_('Requests').rows.forEach(function (r) { reqs[str_(r.RequestID)] = r; });
  const out = [], seen = {};
  read_('Boxes').rows.filter(function (r) { return str_(r.BoxID); }).forEach(function (row) {
    const b = mapBox_(row);
    b.loads.forEach(function (k) {
      const id = k.split('#')[0], batch = Number(k.split('#')[1]) || 0, key = id + '#' + batch, r = reqs[id];
      if (seen[key] || !r || dl[key]) return;
      const st = str_(r.Status);
      if (st === ST.RECEIVED || isOff_(st)) return;
      seen[key] = true;
      const p = pk[key];
      out.push({ key: key, request: id, batch: batch, box: b.id, owner: b.owner, destination: b.destination || reqBranch_(r) || b.branch, clinic: str_(r.Clinic), nurse: str_(r.Nurse),
        type: str_(r.Type), assigned: key in asg ? asg[key] : b.driver || '', pickedBy: p ? p.by : '', pickedAt: p ? p.at : '', loadedAt: b.loadedAt, code: shipCode_(id, batch),
        history: ai[key] ? ai[key].history : [] });
    });
  });
  return out;
}
function getDriverBoard_(user) {
  const me = user.name;
  const list = shipTasks_().filter(function (x) { return x.pickedBy ? x.pickedBy === me : (!x.assigned || x.assigned === me); }).map(function (x) {
    return { key: x.key, code: x.code, request: x.request, batch: x.batch, destination: x.destination, clinic: x.clinic, nurse: x.nurse, emergency: isEmergencyType_(x.type), assigned: x.assigned, picked: !!x.pickedBy, pickedAt: x.pickedAt, loadedAt: x.loadedAt };
  }).sort(function (a, b) { return (b.picked - a.picked) || (b.emergency - a.emergency) || ((b.assigned === me) - (a.assigned === me)) || toMs_(a.loadedAt) - toMs_(b.loadedAt); });
  const since = Date.now() - 7 * 864e5;
  const done = read_('BoxMoves').rows.filter(function (m) { return str_(m.By) === me && str_(m.Action) === 'تسليم' && str_(m.RequestID) && toMs_(m.Timestamp) > since; })
    .map(function (m) { return { at: m.Timestamp, to: str_(m.To), request: str_(m.RequestID), batch: str_(m.Batch), code: shipCode_(m.RequestID, m.Batch), photo: str_(m.Photo), spot: str_(m.Spot) }; })
    .sort(function (a, b) { return toMs_(b.at) - toMs_(a.at); }).slice(0, 40);
  const today = riyadh_(Date.now());
  return { name: me, tasks: list, done: done, doneToday: done.filter(function (x) { return riyadh_(toMs_(x.at)) === today; }).length, places: getBranches_() };
}
/**
 * مسح ملصق الطلب (أو كتابة رقمه القصير) من صفحة السواق: يرجع الطلب لو هو له،
 * وإلا السبب بوضوح: سُلِّم، أو مسند لسواق ثاني، أو غير موجود. الرقم القصير قد يطابق أكثر من طلب ← قائمة يختار منها.
 */
function driverScan_(user, p) {
  p = p || {};
  const me = user.name, all = shipTasks_();
  const mine = function (x) { return x.pickedBy ? x.pickedBy === me : (!x.assigned || x.assigned === me); };
  const brief = function (x) { return { key: x.key, code: x.code, request: x.request, batch: x.batch, destination: x.destination, nurse: x.nurse, clinic: x.clinic, picked: !!x.pickedBy, emergency: isEmergencyType_(x.type) }; };
  let hits;
  if (str_(p.ship)) { const k = shipKeyOf_(p.ship); hits = all.filter(function (x) { return x.key === k; }); if (!hits.length && deliveriesIndex_()[k]) return { state: 'delivered', request: k.split('#')[0] }; }
  else {
    const c = str_(p.code).replace(/\s+/g, '').replace(/^0+(?=\d)/, '');
    if (!c) throw new Error('ERR_REQUIRED');
    hits = all.filter(function (x) { return x.code.replace(/^0+(?=\d)/, '') === c; });
    const own = hits.filter(mine); if (own.length) hits = own;
  }
  if (!hits.length) return { state: 'notfound' };
  if (hits.length > 1) return { state: 'choose', list: hits.filter(mine).map(brief) };
  const x = hits[0];
  if (!mine(x)) return { state: 'other', driver: x.pickedBy || x.assigned, request: x.request, code: x.code };
  return { state: 'mine', task: brief(x) };
}
function driverTask_(key) {
  const x = shipTasks_().filter(function (t) { return t.key === key; })[0];
  if (x) return x;
  if (deliveriesIndex_()[key]) throw new Error('ERR_BOX_DELIVERED');
  throw new Error('ERR_NOT_FOUND');
}
/** «استلمت من التموين» لطلب (شحنة) واحد */
function driverPickup_(user, p) {
  p = p || {};
  const key = str_(p.key), me = user.name, clientKey = str_(p.clientKey).slice(0, 64);
  let done = null, dup = false;
  withLock_(function () {
    resetMemo_();
    const x = driverTask_(key);
    if (x.pickedBy === me) { dup = true; return; }
    if (x.pickedBy) throw new Error('ERR_BOX_PICKED');
    if (x.assigned && x.assigned !== me) throw new Error('ERR_NOT_YOUR_BOX');
    const t = read_('Boxes'), row = t.rows.filter(function (r) { return str_(r.BoxID) === x.box; })[0] || { BoxID: x.box, Owner: x.owner };
    addBoxMove_(row, BOX_HOME, x.destination, 'استلام السواق', me, '', x.request, x.batch, clientKey, { Driver: me });
    logAction_(x.request, 'استلم السواق ' + me + ' الطلب — الشحنة ' + x.batch + ' في الطريق إلى ' + x.destination, me);
    append_('Comments', { Timestamp: new Date(), RequestID: x.request, Author: me, Role: 'نقل', Message: '🚚 استلم السواق ' + me + ' الطلب من التموين (الشحنة ' + x.batch + ') — في الطريق إلى ' + x.destination });
    done = x;
  });
  if (dup) return { ok: true, duplicate: true };
  const r = read_('Requests').rows.filter(function (q) { return str_(q.RequestID) === done.request; })[0];
  if (r && str_(r.Nurse)) {
    nk_('box_picked');
    notifyUser_(str_(r.Nurse), 'جاري نقل طلبك ' + done.request + ' للفرع مع السواق ' + me + ' · In transit with driver ' + me, mailMsg_({ order: ['ar', 'en'], id: done.request, req: mapRequest_(r), step: 3,
      ar: { title: 'جاري نقل طلبك إلى فرع ' + done.destination, lead: 'استلم السواق ' + me + ' طلبك (الشحنة ' + done.batch + ') من التموين.', btn: 'افتح الطلب', foot: 'يصلك تنبيه آخر عند وصوله للفرع. رسالة آلية.' },
      en: { title: 'Your request is on the way to ' + done.destination, lead: 'Driver ' + me + ' picked up your request (shipment ' + done.batch + ') from procurement.', btn: 'Open request', foot: 'You will get another notice when it arrives. Automatic message.' } }));
  }
  return { ok: true };
}
/** «وصل الفرع» لطلب (شحنة) واحد: صورة إلزامية للمكان بالضبط + وصف المكان (اختياري) */
function driverDeliver_(user, p) {
  p = p || {};
  const key = str_(p.key), me = user.name, to = str_(p.to), spot = clean_(p.spot, 120), clientKey = str_(p.clientKey).slice(0, 64);
  if (clientKey && read_('BoxMoves').rows.some(function (m) { return str_(m.ClientKey) === clientKey && str_(m.Action) === 'تسليم'; })) return { ok: true, duplicate: true };
  if (getBranches_().indexOf(to) === -1) throw new Error('ERR_BAD_PLACE');
  const pre = driverTask_(key);
  if (!pre.pickedBy) throw new Error('ERR_NOT_PICKED');
  if (pre.pickedBy !== me) throw new Error('ERR_NOT_YOUR_BOX');
  if (!p.photo) throw new Error('ERR_PHOTO_REQUIRED');
  const photo = saveLabPhoto_('DRV-' + pre.request + '-' + pre.batch + '-' + Date.now(), p.photo);
  let x = null;
  withLock_(function () {
    resetMemo_();
    x = driverTask_(key);
    if (x.pickedBy !== me) throw new Error('ERR_NOT_YOUR_BOX');
    const now = new Date(), t = tableWithCols_('Boxes'), row = t.rows.filter(function (r) { return str_(r.BoxID) === x.box; })[0] || { BoxID: x.box, Owner: x.owner };
    addBoxMove_(row, BOX_HOME, to, 'تسليم', me, photo, x.request, x.batch, clientKey, { Driver: me, Spot: spot });
    logAction_(x.request, 'وصل الطلب فرع ' + to + (spot ? ' (' + spot + ')' : '') + ' — الشحنة ' + x.batch + ' — السواق ' + me, me);
    append_('Comments', { Timestamp: now, RequestID: x.request, Author: me, Role: 'نقل', Message: '📦 وصل الطلب إلى فرع ' + to + (spot ? ' — المكان: ' + spot : '') + ' (الشحنة ' + x.batch + ') — بانتظار استلام الممرضة' });
    // البوكس داخلي: إذا وصلت كل شحناته يُسجَّل في الفرع
    if (row.Loads !== undefined) {
      delete MEMO_.dlv;
      const b = mapBox_(row), dl = deliveriesIndex_();
      if (b.loads.length && b.loads.every(function (k) { return dl[k.split('#')[0] + '#' + Number(k.split('#')[1])]; }))
        setMany_(t, [{ row: row, obj: Object.assign({ Location: to, Status: BX_ST.DELIVERED, Destination: '', UpdatedAt: now, UpdatedBy: me + ' (نقل)', Photo: photo }, BOX_TRIP_CLEAR_) }]);
    }
  });
  notifyArrival_(x, to, me);
  return { ok: true };
}
/** إبلاغ وصول شحنة للفرع: الممرضة (افحصي ووقّعي) + الطبيب والتشغيل وإدارة الفرع للمتابعة */
function notifyArrival_(x, to, driver) {
  const r = read_('Requests').rows.filter(function (q) { return str_(q.RequestID) === x.request; })[0];
  if (!r) return;
  nk_('box_arrived');
  if (str_(r.Nurse)) notifyUser_(str_(r.Nurse), 'وصل طلبك ' + x.request + ' إلى فرع ' + to + ' · Arrived, check and sign', mailMsg_({ order: ['en', 'ar'], id: x.request, req: mapRequest_(r), step: 4,
    en: { title: 'Your request reached the ' + to + ' branch', lead: 'Shipment ' + x.batch + ' was delivered by ' + driver + '.', action: 'Check the items, enter what you received, reject anything that does not match (with a photo), then sign.', btn: 'Open receipt', foot: 'Automatic message, please do not reply.' },
    ar: { title: 'وصل طلبك إلى فرع ' + to, lead: 'سلّم السواق ' + driver + ' الشحنة ' + x.batch + '.', action: 'افحصي الأصناف، اكتبي الكمية المستلمة، ارفضي أي صنف غير مطابق مع صورة، ثم وقّعي.', btn: 'افتح الاستلام', foot: 'رسالة آلية، لا تردي عليها.' } }));
  const br = reqBranch_(r) || to, doc = str_(r.Doctor), docAcc = doc ? doctorAccounts_()[doc] : '';
  nk_('arrived_watch');
  notifyNames_([docAcc].concat(opsManagers_(), branchManagers_(br)), 'وصل الطلب ' + x.request + ' إلى فرع ' + br + ' · Request arrived at the branch', mailMsg_({ order: ['ar', 'en'], id: x.request, req: mapRequest_(r), step: 4,
    ar: { title: 'وصل الطلب إلى فرع ' + br, lead: 'سلّم السواق ' + driver + ' الشحنة ' + x.batch + '، والطلب بانتظار استلام الممرضة ' + str_(r.Nurse) + ' وتوقيعها.', btn: 'افتح الطلب', foot: 'وصلك هذا للمتابعة (الطبيب / التشغيل / إدارة الفرع). لا يحتاج منك إجراء.' },
    en: { title: 'The request reached the ' + br + ' branch', lead: 'Driver ' + driver + ' delivered shipment ' + x.batch + '. It is waiting for nurse ' + str_(r.Nurse) + ' to receive and sign.', btn: 'Open request', foot: 'Sent for follow-up (doctor / operations / branch management). No action needed.' } }));
}
/** رمز رابط «الشحنات (السواق)» (يُنشأ مرة في Settings ← DriverToken، ويمكن تغييره من الشيت لإبطال الرابط القديم) */
function driverToken_() {
  let tk = str_(getSetting_('DriverToken', ''));
  if (tk) return tk;
  withLock_(function () {
    tk = str_(getSetting_('DriverToken', ''));
    if (!tk) { tk = newToken_(); append_('Settings', { Key: 'DriverToken', Value: tk, Notes: 'رمز رابط الشحنات (السواق) — غيّره لإبطال الرابط القديم' }); }
  });
  return tk;
}
function driverTasks_(p) {
  p = p || {};
  const tk = str_(getSetting_('DriverToken', ''));
  if (!tk || str_(p.k) !== tk) throw new Error('ERR_BAD_LINK');
  const boxes = read_('Boxes').rows.map(mapBox_).filter(function (b) { return b.id && boxPending_(b); });
  // بدون رمز البوكس: التسليم فقط بمسح الـ QR على البوكس نفسه (لا يُسلَّم من القائمة) — من القائمة: «استلمت الطلبية» فقط
  const list = boxes.map(function (b) {
    return { id: b.id, owner: b.owner, branch: b.branch, status: b.status, location: b.location, destination: b.destination, since: b.updatedAt, count: b.loads.length,
      to: boxRecipients_(loadsInfo_(b.loads)), driver: b.driver, pickedBy: b.pickedBy, pickedAt: b.pickedAt };
  }).sort(function (a, b) { return toMs_(a.since) - toMs_(b.since); });
  // الشكل القديم (قائمة) للإصدارات السابقة من الصفحة؛ الجديد يطلب v=2 ليأخذ أسماء السواقين أيضاً
  return p.v === 2 ? { list: list, drivers: driverNames_() } : list;
}
/* =====================================================================
 *  «مع السواق»: التموين يوزّع البوكس على سواق، والسواق يضغط «استلمت الطلبية» باسمه
 *  ← نعرف من شال الطلبية ومتى، قبل «وصل الفرع». بعد التسليم تُمسح الحقول (BOX_TRIP_CLEAR_).
 * ===================================================================== */
/** أسماء السواقين (Settings ← Drivers، اسم في كل سطر أو مفصولة بفاصلة) */
function driverAccounts_() {
  return read_('Users').rows.filter(function (u) { return str_(u.Name) && roleScreen_(u.Role) === 'driver'; }).map(function (u) { return str_(u.Name); });
}
function driverNames_() {
  const acc = driverAccounts_();
  return acc.concat(driverNamesSaved_().filter(function (n) { return acc.indexOf(n) === -1; }));
}
function driverNamesSaved_() {
  const seen = {};
  return str_(getSetting_('Drivers', '')).split(/[\n,،]+/).map(function (x) { return clean_(x, 60); })
    .filter(function (x) { if (!x || seen[x]) return false; seen[x] = true; return true; });
}
function writeDrivers_(names, user) {
  const t = freshTable_('Settings');
  const row = t.rows.filter(function (r) { return str_(r.Key) === 'Drivers'; })[0];
  const v = names.join('\n');
  if (row) setCells_(t, row, { Value: v });
  else append_('Settings', { Key: 'Drivers', Value: v, Notes: 'أسماء السواقين (اسم في كل سطر) — يوزّع عليهم التموين البوكسات' });
  resetMemo_();
}
/** التموين يحفظ قائمة السواقين */
function saveDrivers_(user, names) {
  const seen = {};
  const list = (Array.isArray(names) ? names : str_(names).split(/[\n,،]+/)).map(function (x) { return clean_(x, 60); })
    .filter(function (x) { if (!x || seen[x]) return false; seen[x] = true; return true; }).slice(0, 50);
  withLock_(function () { writeDrivers_(list, user); logAction_('', 'تعديل قائمة السواقين (' + list.length + ')', user.name); });
  return { drivers: list };
}
/** التموين يوزّع بوكساً (فيه شحنة أو مطلوب نقله) على سواق — الاسم الجديد يُضاف للقائمة. اسم فارغ = إلغاء التوزيع */
function assignBoxDriver_(user, boxId, name) {
  name = clean_(name, 60);
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('Boxes');
    const row = t.rows.filter(function (r) { return str_(r.BoxID) === str_(boxId); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const b = mapBox_(row);
    if (!boxPending_(b)) throw new Error('ERR_BOX_DELIVERED');
    if (b.pickedBy) throw new Error('ERR_BOX_PICKED'); // شالها سواق فعلاً
    if (name === b.driver) return;
    setMany_(t, [{ row: row, obj: { Driver: name, UpdatedAt: new Date(), UpdatedBy: user.name } }]);
    addBoxMove_(row, b.location, b.destination || b.location, name ? 'توزيع على السواق' : 'إلغاء التوزيع', user.name + (name ? ' ← ' + name : ''), '', '', '');
    if (name && driverNames_().indexOf(name) === -1) writeDrivers_(driverNamesSaved_().concat([name]), user);
  });
  return true;
}
/** بيانات ملصقات الطلبات / كشف السواق للتموين: { request } أو { box } أو { driver } أو { keys } */
function getShipLabels_(user, p) {
  p = p || {};
  const reqs = {};
  read_('Requests').rows.forEach(function (r) { reqs[str_(r.RequestID)] = r; });
  const list = shipTasks_().filter(function (x) {
    if (str_(p.request)) return x.request === str_(p.request) && (!p.batch || x.batch === Number(p.batch));
    if (str_(p.box)) return x.box === str_(p.box);
    if (p.driver !== undefined && p.driver !== null) return (x.pickedBy || x.assigned) === str_(p.driver);
    if (Array.isArray(p.keys)) return p.keys.indexOf(x.key) !== -1;
    return true;
  }).map(function (x) {
    const r = reqs[x.request] || {};
    return { key: x.key, code: x.code, request: x.request, batch: x.batch, destination: x.destination, nurse: x.nurse, clinic: x.clinic, box: x.box,
      driver: x.pickedBy || x.assigned || '', picked: !!x.pickedBy, emergency: isEmergencyType_(x.type), doctor: str_(r.Doctor), loadedAt: x.loadedAt };
  }).sort(function (a, b) { return a.destination.localeCompare(b.destination) || (b.emergency - a.emergency) || a.request.localeCompare(b.request); });
  return { list: list, drivers: driverNames_() };
}

/**
 * التموين يعيد إسناد طلب (شحنة) لسواق آخر — السبب إلزامي، ويُسجَّل: كان لفلان ← صار لفلان.
 * لو كان السواق الأول استلمها، الجديد يستلمها من جديد (والأول تختفي من صفحته).
 */
function reassignShipDriver_(user, p) {
  p = p || {};
  const key = str_(p.key), to = clean_(p.driver, 60), reason = clean_(p.reason, 300);
  if (!key || !to) throw new Error('ERR_REQUIRED');
  if (reason.length < 3) throw new Error('ERR_REASON_REQUIRED');
  const out = withLock_(function () {
    resetMemo_();
    const x = driverTask_(key), from = x.pickedBy || x.assigned || '';
    if (to === from) throw new Error('ERR_SAME_DRIVER');
    tableWithCols_('BoxMoves');
    const row = read_('Boxes').rows.filter(function (r) { return str_(r.BoxID) === x.box; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    addBoxMove_(row, BOX_HOME, x.destination, SHIP_REASSIGN_, user.name, '', x.request, x.batch, '', { Driver: to, Note: reason });
    const msg = '🚚 إعادة إسناد التوصيل' + (x.batch > 1 ? ' (الشحنة ' + x.batch + ')' : '') + ': ' + (from ? 'كان لـ ' + from + (x.pickedBy ? ' (استلمها)' : '') + ' ← ' : '') + 'صار لـ ' + to + ' — السبب: ' + reason;
    append_('Comments', { Timestamp: new Date(), RequestID: x.request, Author: user.name, Role: user.role, Message: msg });
    logAction_(x.request, msg, user.name);
    if (driverNames_().indexOf(to) === -1) writeDrivers_(driverNamesSaved_().concat([to]), user);
    return { from: from, request: x.request, destination: x.destination };
  });
  try {
    nk_('shipped');
    notifyUser_(to, 'طلب أُسند لك للتوصيل - ' + out.request, 'أُسند لك توصيل الطلب ' + out.request + ' إلى فرع ' + out.destination + '\nالسبب: ' + reason);
    if (out.from) notifyUser_(out.from, 'أُعيد إسناد طلب - ' + out.request, 'الطلب ' + out.request + ' أُسند إلى ' + to + ' — السبب: ' + reason);
  } catch (e) { /* الإشعار اختياري */ }
  resetMemo_();
  return getBoxes_(user);
}

/** صفحة السواق (رابط الشحنات): «استلمت الطلبية» باسمه ← البوكس «مع السواق» */
function boxPickup_(p) {
  p = p || {};
  // من رابط الشحنات (رمز السواق) أو من مسح QR البوكس نفسه (رمز البوكس)
  const tk = str_(getSetting_('DriverToken', ''));
  if (!DRIVER_USER_ && !(tk && str_(p.k) === tk)) boxByToken_(p);
  const driver = DRIVER_USER_ ? DRIVER_USER_.name : clean_(p.driver, 60), clientKey = str_(p.clientKey).slice(0, 64);
  if (!driver) throw new Error('ERR_DRIVER_NAME');
  const out = { ok: true };
  let picked = null;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('Boxes');
    const row = t.rows.filter(function (r) { return str_(r.BoxID) === str_(p.box); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const b = mapBox_(row);
    if (b.pickedBy === driver) { out.duplicate = true; return; } // ضغطها مرتين / إعادة المحاولة
    if (!boxPending_(b)) throw new Error('ERR_BOX_DELIVERED');
    if (b.pickedBy) throw new Error('ERR_BOX_PICKED');
    if (b.driver && b.driver !== driver) throw new Error('ERR_NOT_YOUR_BOX');
    const now = new Date();
    setMany_(t, [{ row: row, obj: { Driver: b.driver || driver, PickedBy: driver, PickedAt: now, UpdatedAt: now, UpdatedBy: driver + ' (سواق)' } }]);
    const info = loadsInfo_(b.loads);
    const to = b.destination || b.branch;
    if (!info.length) addBoxMove_(row, b.location, to, 'استلام السواق', driver, '', '', '', clientKey);
    info.forEach(function (l) {
      addBoxMove_(row, b.location, to, 'استلام السواق', driver, '', l.request, l.batch, clientKey);
      logAction_(l.request, 'استلم السواق ' + driver + ' بوكس ' + b.owner + ' (' + b.id + ') — الشحنة ' + l.batch + ' في الطريق إلى ' + to, driver);
      append_('Comments', { Timestamp: now, RequestID: l.request, Author: driver, Role: 'سواق', Message: '🚚 استلم السواق ' + driver + ' البوكس ' + b.id + ' من التموين (الشحنة ' + l.batch + ') — جاري النقل إلى ' + to });
    });
    picked = { info: info, to: to, id: b.id };
  });
  // تنبيه داخل النظام للممرضة: طلبك في الطريق ومع من
  if (picked) {
    const reqs = {};
    read_('Requests').rows.forEach(function (r) { reqs[str_(r.RequestID)] = r; });
    const done = {};
    picked.info.forEach(function (l) {
      const r = reqs[l.request];
      if (!r || !str_(r.Nurse) || done[l.request]) return;
      done[l.request] = true;
      nk_('box_picked');
      notifyUser_(str_(r.Nurse), 'جاري نقل طلبك ' + l.request + ' للفرع مع السواق ' + driver + ' · In transit with driver ' + driver, mailMsg_({ order: ['ar', 'en'], id: l.request, req: mapRequest_(r), step: 4,
        ar: { title: 'جاري نقل طلبك إلى فرع ' + picked.to, lead: 'استلم السواق ' + driver + ' البوكس ' + picked.id + ' (الشحنة ' + l.batch + ') من التموين.', btn: 'افتح الطلب', foot: 'يصلك إشعار آخر عند وصول البوكس للفرع. رسالة آلية، لا تردي عليها.' },
        en: { title: 'Your request is on the way to ' + picked.to, lead: 'Driver ' + driver + ' picked up box ' + picked.id + ' (shipment ' + l.batch + ') from procurement.', btn: 'Open request', foot: 'You will get another notice when the box reaches the branch. Automatic message, please do not reply.' } }));
    });
  }
  return out;
}
/** شاشة التموين: كل البوكسات + آخر حركة + رابط الـ QR لكل بوكس + رابط الشحنات (السواق) */
function getBoxes_(user) {
  const tasks = {};
  shipTasks_().forEach(function (x) { tasks[x.key] = x; });
  const moves = {};
  read_('BoxMoves').rows.forEach(function (m) { const id = str_(m.BoxID); if (id) (moves[id] = moves[id] || []).push(m); });
  const list = read_('Boxes').rows.filter(function (r) { return str_(r.BoxID); }).map(function (r) {
    const b = mapBox_(r);
    b.k = str_(r.Token);
    b.loads = loadsInfo_(b.loads).map(function (l) {
      const x = tasks[l.request + '#' + l.batch];
      return x ? Object.assign(l, { key: x.key, assigned: x.assigned, pickedBy: x.pickedBy, pickedAt: x.pickedAt, history: x.history }) : l;
    });
    b.history = (moves[b.id] || []).slice(-8).reverse().map(function (m) {
      return { time: m.Timestamp, from: str_(m.From), to: str_(m.To), action: str_(m.Action), by: str_(m.By), photo: str_(m.Photo), request: str_(m.RequestID), batch: str_(m.Batch) };
    });
    return b;
  });
  // زمن التوصيل: من التحميل إلى وصول الفرع (آخر 60 يوماً)
  const loadAt = {}, hrs = [];
  read_('BoxMoves').rows.forEach(function (m) {
    const k = str_(m.RequestID) + '#' + str_(m.Batch);
    if (str_(m.Action) === 'تحميل') loadAt[k] = toMs_(m.Timestamp);
    else if (str_(m.Action) === 'تسليم' && loadAt[k] && str_(m.To) !== BOX_HOME && Date.now() - toMs_(m.Timestamp) < 60 * 864e5) hrs.push((toMs_(m.Timestamp) - loadAt[k]) / 36e5);
  });
  // مدراء الفروع / التشغيل: اطلاع فقط — بلا رموز QR ولا رابط السواق (من يملكها يستطيع التسليم)، وفرعهم فقط
  if (user.screen !== 'procurement' && user.screen !== 'admin') {
    const br = SCOPE_BRANCH_;
    return { readOnly: true, places: boxPlaces_(),
      boxes: list.filter(function (b) { return !br || b.branch === br || b.location === br || b.destination === br; })
        .map(function (b) { delete b.k; return b; }) };
  }
  return { boxes: list, places: boxPlaces_(), driverToken: driverToken_(), drivers: driverNames_(),
    avgDeliveryHrs: hrs.length ? Math.round(hrs.reduce(function (a, x) { return a + x; }, 0) / hrs.length * 10) / 10 : null,
    appUrl: appUrl_() };
}
function appUrl_() { try { return ScriptApp.getService().getUrl() || ''; } catch (e) { return ''; } }
/** التموين يطلب نقل بوكس (مثلاً إرجاعه للتموين قبل تعبئته) ← يظهر في الشحنات (السواق) */
function requestBoxMove_(user, boxId, to) {
  to = str_(to);
  if (boxPlaces_().indexOf(to) === -1) throw new Error('ERR_BAD_PLACE');
  withLock_(function () {
    resetMemo_();
    const row = read_('Boxes').rows.filter(function (r) { return str_(r.BoxID) === str_(boxId); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const b = mapBox_(row);
    if (b.location === to && !b.loads.length) {
      setMany_(read_('Boxes'), [{ row: row, obj: { Status: BX_ST.EMPTY, Destination: '', UpdatedAt: new Date(), UpdatedBy: user.name } }]);
      return;
    }
    if (b.loads.length && b.status === BX_ST.DELIVERED) throw new Error('ERR_BOX_LOADED'); // فيه شحنة بانتظار استلام الممرضة
    setMany_(read_('Boxes'), [{ row: row, obj: { Status: b.loads.length ? BX_ST.READY : BX_ST.MOVE, Destination: to, UpdatedAt: new Date(), UpdatedBy: user.name } }]);
    addBoxMove_(row, b.location, to, 'طلب نقل', user.name, '', '', '');
  });
  const mail = str_(getSetting_('DriverEmail', ''));
  if (mail && notifyOn_('driver')) sendMail_(mail, 'مطلوب نقل بوكس ' + str_(boxId) + ' إلى ' + to, 'مطلوب نقل البوكس ' + str_(boxId) + ' إلى ' + to + '.');
  return true;
}
/** بوكس جديد يدوياً (لطبيب/عيادة قبل أول إرسال، لطباعة الستيكر مبكراً) */
function addBox_(user, owner, branch) {
  owner = clean_(owner, 120); branch = str_(branch);
  if (!owner) throw new Error('ERR_REQUIRED');
  if (branch && getBranches_().indexOf(branch) === -1) throw new Error('ERR_BAD_PLACE');
  let id = '';
  withLock_(function () { resetMemo_(); id = str_(ensureBox_(owner, user, branch).BoxID); });
  return { id: id };
}
/**
 * بوكسات بأثر رجعي للطلبات السابقة: بوكس لكل (صاحب + فرع) لكل طلب أُرسل له شيء.
 * الشحنة المستلمة ← البوكس موجود في الفرع فارغاً · الشحنة المرسلة غير المستلمة ← تُحمَّل في البوكس (جاهز للنقل).
 * تكرار التشغيل آمن: لا يكرر بوكساً ولا تحميلاً.
 */
function backfillBoxes_(user) {
  const out = { created: 0, loaded: 0, requests: 0 };
  withLock_(function () {
    resetMemo_();
    const before = read_('Boxes').rows.filter(function (r) { return str_(r.BoxID); }).length;
    const loaded = {};
    read_('Boxes').rows.forEach(function (r) { boxLoads_(r.Loads).forEach(function (k) { loaded[k] = true; }); });
    const items = {};
    read_('RequestItems').rows.forEach(function (r) { (items[str_(r.RequestID)] = items[str_(r.RequestID)] || []).push(r); });
    const now = new Date();
    read_('Requests').rows.forEach(function (row) {
      const req = mapRequest_(row);
      if (!req.id || isOff_(req.status)) return;
      const st = shipState_(req, items[req.id] || []);
      if (!st.ships.length) return;
      const bp = boxPick_(req);
      if (!bp.owner) return;
      out.requests++;
      // بوكس جديد لطلب سابق: مكانه الفرع (آخر ما وصله)؛ وأي شحنة لم تُستلم تُحمَّل فيه
      ensureBox_(bp.owner, user, bp.branch, bp.branch || BOX_HOME);
      st.ships.forEach(function (g) {
        const key = req.id + '#' + g.batch;
        if (g.received || loaded[key]) return;
        loadBox_(req, g.batch, user, now, null, true);
        loaded[key] = true;
        out.loaded++;
      });
    });
    out.created = read_('Boxes').rows.filter(function (r) { return str_(r.BoxID); }).length - before;
  });
  return out;
}
/** حالة التوصيل لكل شحنة (للطلبات): آخر «تسليم» لفرع لكل طلب#شحنة */
/**
 * المرحلة الأخيرة للمتابعة: arrivedAt = أول وصول لبوكس الطلب للفرع (خطوة «وصل الفرع» في التايم لاين)،
 * awaitingDelivery = شحنة أُرسلت ولم يسلّمها السواق للفرع ولم تُستلم بعد
 */
function arrivalOf_(id, ships) {
  const dl = deliveriesIndex_();
  let first = '';
  let waiting = false;
  const pk = pickupsIndex_();
  let picked = null, onTheWay = null;
  ships.forEach(function (g) {
    const d = dl[id + '#' + Number(g.batch)];
    if (d && (!first || toMs_(d.at) < toMs_(first))) first = d.at;
    if (!g.received && !d) waiting = true;
    // «مع السواق»: أول استلام للسواق (للتايم لاين)، وشحنة في الطريق الآن (للحالة)
    const p = pk[id + '#' + Number(g.batch)];
    if (p && (!picked || toMs_(p.at) < toMs_(picked.at))) picked = p;
    if (p && !g.received && !d) onTheWay = p;
  });
  return { arrivedAt: first, awaitingDelivery: waiting, pickedAt: picked ? picked.at : '', pickedBy: picked ? picked.by : '',
    onTheWay: onTheWay ? { by: onTheWay.by, at: onTheWay.at } : null };
}
/** آخر «استلام السواق» لكل طلب#شحنة */
function pickupsIndex_() {
  if (MEMO_.pku) return MEMO_.pku;
  const out = {};
  read_('BoxMoves').rows.forEach(function (m) {
    if (!str_(m.RequestID)) return;
    const k = str_(m.RequestID) + '#' + Number(m.Batch);
    // إعادة الإسناد بعد الاستلام: السواق الجديد يستلمها من جديد
    if (str_(m.Action) === SHIP_REASSIGN_) { delete out[k]; return; }
    if (str_(m.Action) !== 'استلام السواق') return;
    out[k] = { at: m.Timestamp, by: str_(m.By) };
  });
  return (MEMO_.pku = out);
}
function deliveriesIndex_() {
  if (MEMO_.dlv) return MEMO_.dlv;
  const out = {};
  read_('BoxMoves').rows.forEach(function (m) {
    if (str_(m.Action) !== 'تسليم' || str_(m.To) === BOX_HOME || !str_(m.RequestID)) return;
    out[str_(m.RequestID) + '#' + Number(m.Batch)] = { at: m.Timestamp, to: str_(m.To), by: str_(m.By), photo: str_(m.Photo), box: str_(m.BoxID) };
  });
  return (MEMO_.dlv = out);
}

/* =====================================================================
 *  مشاكل الاستلام المؤثرة على الحسبة («طلبات فيها مشكلة»)
 *  - عند الاستلام: كمية مستلمة أقل من المرسلة ← مشكلة «receipt» + إشعار لأصحاب صلاحية receipt_audit (المالية…)
 *  - بعد التوقيع (خلال ReceiptIssueDays، افتراضي 7 أيام): الممرضة ترفع «تصحيح استلام» (نقص / صنف خطأ / تالف)
 *    ← تنبيه شديد لأصحاب receipt_audit (المالية والتنفيذي والأدمن وقسم الجودة) لمحاسبة التموين، مع اسم من جهّز الشحنة
 *  - التموين يقرر: اعتماد / رفض (بسبب). فوق ReceiptIssueFinanceLimit (افتراضي 500 ر.س) يلزم اعتماد المالية بعده
 *  - الاعتماد: صافي المستلم = الفعلي، والنقص يعود «متبقياً» ويُرسل تلقائياً كشحنة «ناقص — تابعة للشحنة N»
 * ===================================================================== */
const RI_ST = { OPEN: 'open', FINANCE: 'finance', APPROVED: 'approved', REJECTED: 'rejected' };
const RI_KINDS = ['short', 'wrong', 'damaged'];
const RI_KIND_AR = { short: 'نقص في الكمية', wrong: 'صنف خطأ', damaged: 'تالف' };
function riDays_() { const d = Math.floor(num_(getSetting_('ReceiptIssueDays', 7))); return d >= 1 && d <= 60 ? d : 7; }
function riLimit_() { const v = num_(getSetting_('ReceiptIssueFinanceLimit', 500)); return isNaN(v) || v < 0 ? 500 : v; }
function riUnit_(reqId, item) {
  const line = itemsOf_(reqId).filter(function (r) { return str_(r.ItemName) === item; })[0];
  return unitPrice_(line, catalogPrices_()[str_(item).toLowerCase()] || 0) || 0;
}
function riOpenIndex_() {
  if (MEMO_.riOpen) return MEMO_.riOpen;
  const out = {};
  read_('ReceiptIssues').rows.forEach(function (r) { const st = str_(r.Status); if (st === RI_ST.OPEN || st === RI_ST.FINANCE) out[str_(r.RequestID)] = (out[str_(r.RequestID)] || 0) + 1; });
  return (MEMO_.riOpen = out);
}
function mapRcptIssue_(r, reqs) {
  const req = reqs && reqs[str_(r.RequestID)];
  return { id: str_(r.IssueID), request: str_(r.RequestID), batch: Number(r.Batch) || 0, item: str_(r.ItemName), stage: str_(r.Stage), kind: str_(r.Kind),
    sent: Number(r.SentQty) || 0, signed: Number(r.SignedQty) || 0, actual: Number(r.ActualQty) || 0, short: Number(r.ShortQty) || 0,
    unit: priceVisible_() ? Number(r.UnitPrice) || 0 : undefined, value: priceVisible_() ? Number(r.Value) || 0 : undefined,
    note: str_(r.Note), photo: str_(r.Photo), createdAt: r.CreatedAt, createdBy: str_(r.CreatedBy), dispatchedBy: str_(r.DispatchedBy), status: str_(r.Status),
    decidedAt: r.DecidedAt, decidedBy: str_(r.DecidedBy), decisionNote: str_(r.DecisionNote), financeAt: r.FinanceAt, financeBy: str_(r.FinanceBy), financeNote: str_(r.FinanceNote),
    overLimit: (Number(r.Value) || 0) > riLimit_(),
    doctor: req ? req.doctor : '', clinic: req ? req.clinic : '', branch: req ? req.branch : '', nurse: req ? req.nurse : '', department: req ? req.department : '', type: req ? req.type : '' };
}
/** التنبيه الشديد: لأصحاب صلاحية receipt_audit (بالصلاحية لا بالشاشة) + التموين المسؤول */
function riAlert_(req, list, stage) {
  const sev = stage !== 'receipt';
  const total = list.reduce(function (a, x) { return a + (Number(x.Value) || 0); }, 0);
  const lines = list.map(function (x) { return (RI_KIND_AR[x.Kind] || x.Kind) + ' · ' + x.ItemName + ': أُرسل ' + x.SentQty + (sev ? '، وُقّع ' + x.SignedQty : '') + '، الفعلي ' + x.ActualQty + ' (فرق ' + x.ShortQty + ')' + (x.DispatchedBy ? ' — جهّزها: ' + x.DispatchedBy : ''); });
  const subject = (sev ? '⚠️ تنبيه: مشكلة استلام تؤثر على الحسبة المالية — بحاجة مراجعة ومحاسبة التموين · ' : 'تنبيه للمالية: المستلم أقل من المرسل · ') + req.id;
  const body = mailMsg_({ order: ['ar', 'en'], id: req.id, req: req,
    ar: { title: sev ? 'يوجد مشكلة بمستهلك أو كمية تؤثر على الحسبة المالية — بحاجة إلى مراجعة' : 'كتبت الممرضة كمية مستلمة أقل من المرسلة',
      lead: (sev ? 'رفعت ' : 'سجّلت ') + str_(list[0].CreatedBy) + (sev ? ' تصحيح استلام على الشحنة ' : ' عند استلام الشحنة ') + list[0].Batch + ' بعد مقارنة المرسل بالواقع.' + (total ? ' القيمة المتأثرة: ' + round2_(total) + ' ر.س.' : ''),
      action: 'تابع القرار في «طلبات فيها مشكلة» — التموين مسؤول عن التصحيح أو التبرير' + (total > riLimit_() ? '، والمالية تعتمد بعده لأن القيمة فوق ' + riLimit_() + ' ر.س.' : '.'),
      lines: lines, btn: 'افتح الطلب', foot: 'وصلك هذا لأن لديك صلاحية «مراجعة مشاكل الاستلام والحسبة».' },
    en: { title: sev ? 'A consumable or quantity problem affects the financial totals — review needed' : 'The nurse recorded less than was sent',
      lead: str_(list[0].CreatedBy) + (sev ? ' filed a receipt correction on shipment ' : ' recorded at receipt of shipment ') + list[0].Batch + '.',
      action: 'Follow the decision in «Problem requests» — procurement must correct or justify it.', btn: 'Open request', foot: 'You received this because you have the «Receipt problems review» permission.' } });
  nk_('receipt_issue'); notifyPerm_('receipt_audit', subject, body);
  nk_('receipt_issue'); notifyProcurement_(req.department, subject, body);
}
/** بعد التوقيع: الممرضة تصحّح المستلم الفعلي لأصناف شحنة استلمتها (خلال المهلة) */
function createReceiptIssue_(user, requestId, p) {
  p = p || {};
  const note = clean_(p.note, 1000), key = clean_(p.clientKey, 120), batch = Math.floor(Number(p.batch)) || 0;
  if (!note) throw new Error('ERR_NOTE_REQUIRED');
  if (!Array.isArray(p.lines) || !p.lines.length) throw new Error('ERR_NO_ITEMS');
  let photo = '';
  if (p.photo) { try { photo = saveImage_(requestId + '-S' + batch + '-issue-' + Date.now(), p.photo).url; } catch (e) { console.error(e); } }
  let made = [], req;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('ReceiptIssues');
    if (key && t.rows.some(function (r) { return str_(r.ClientKey).indexOf(key + ':') === 0; })) { made = null; return; }
    req = guardSee_(user, requestId).req;
    if (user.screen === 'nurse' && req.nurse !== user.name) throw new Error('ERR_FORBIDDEN');
    const st = shipState_(req, itemsOf_(req.id));
    const ship = st.ships.filter(function (g) { return g.batch === batch; })[0];
    if (!ship || !ship.received) throw new Error('ERR_NOT_RECEIVED');
    if (ship.receivedAt && Date.now() - toMs_(ship.receivedAt) > riDays_() * 864e5) throw new Error('ERR_ISSUE_LATE');
    const si = shipItemsIndex_()[req.id] || [], unit = {};
    const seen = {};
    p.lines.forEach(function (l) {
      const item = str_(l.item), kind = str_(l.kind), actual = Math.floor(Number(l.actual));
      if (!item || seen[item]) throw new Error('ERR_CONFLICT'); seen[item] = true;
      if (RI_KINDS.indexOf(kind) === -1) throw new Error('ERR_BAD_KIND');
      const line = ship.items.filter(function (x) { return x.item === item; })[0];
      if (!line) throw new Error('ERR_NOT_FOUND');
      const signed = line.receivedQty === '' ? Number(line.qty) : Number(line.receivedQty);
      if (!(actual >= 0) || actual >= signed) throw new Error('ERR_ISSUE_QTY');
      if (t.rows.some(function (r) { return str_(r.RequestID) === req.id && Number(r.Batch) === batch && str_(r.ItemName) === item && [RI_ST.OPEN, RI_ST.FINANCE].indexOf(str_(r.Status)) !== -1; })) throw new Error('ERR_ISSUE_EXISTS');
      const src = si.filter(function (x) { return Number(x.Batch) === batch && str_(x.ItemName) === item; })[0];
      unit[item] = unit[item] === undefined ? riUnit_(req.id, item) : unit[item];
      const short = signed - actual;
      made.push({ IssueID: 'ISS-' + Utilities.getUuid().slice(0, 8).toUpperCase(), ClientKey: key ? key + ':' + item : '', RequestID: req.id, Batch: batch, ItemName: item, Stage: 'after_sign', Kind: kind,
        SentQty: Number(line.qty), SignedQty: signed, ActualQty: actual, ShortQty: short, UnitPrice: unit[item], Value: round2_(short * unit[item]), Note: note, Photo: photo,
        CreatedAt: new Date(), CreatedBy: user.name, DispatchedBy: src ? str_(src.DispatchedBy) : '', Status: RI_ST.OPEN });
    });
    made.forEach(function (r) { append_('ReceiptIssues', r); });
    logAction_(req.id, 'تصحيح استلام الشحنة ' + batch + ' بانتظار التموين: ' + made.map(function (r) { return r.ItemName + ' (وُقّع ' + r.SignedQty + '، الفعلي ' + r.ActualQty + ')'; }).join('، ') + ' — ' + note, user.name);
    append_('Comments', { Timestamp: new Date(), RequestID: req.id, Author: user.name, Role: user.role, Message: '⚠️ تصحيح استلام الشحنة ' + batch + ': ' + made.map(function (r) { return r.ItemName + ' — الفعلي ' + r.ActualQty + ' بدل ' + r.SignedQty + ' (' + RI_KIND_AR[r.Kind] + ')'; }).join('، ') + ' — ' + note });
  });
  if (made === null) return { ok: true, duplicate: true };
  riAlert_(req, made, 'after_sign');
  return { ok: true, ids: made.map(function (r) { return r.IssueID; }) };
}
/** عند الاستلام: المستلم أقل من المرسل (داخل قفل receiveShipment_) */
function receiptShortIssues_(req, ship, qty, rejects, user) {
  const out = [], si = shipItemsIndex_()[req.id] || [];
  ship.items.forEach(function (it) {
    const n = it.item;
    if (!(n in qty) || rejects[n] || !(qty[n] < Number(it.qty))) return;
    const src = si.filter(function (x) { return Number(x.Batch) === ship.batch && str_(x.ItemName) === n; })[0];
    const unit = riUnit_(req.id, n), short = Number(it.qty) - qty[n];
    out.push({ IssueID: 'ISS-' + Utilities.getUuid().slice(0, 8).toUpperCase(), ClientKey: '', RequestID: req.id, Batch: ship.batch, ItemName: n, Stage: 'receipt', Kind: 'short',
      SentQty: Number(it.qty), SignedQty: qty[n], ActualQty: qty[n], ShortQty: short, UnitPrice: unit, Value: round2_(short * unit), Note: 'المستلم أقل من المرسل عند الاستلام',
      Photo: '', CreatedAt: new Date(), CreatedBy: user.name, DispatchedBy: src ? str_(src.DispatchedBy) : '', Status: RI_ST.OPEN });
  });
  if (out.length) { tableWithCols_('ReceiptIssues'); out.forEach(function (r) { append_('ReceiptIssues', r); }); }
  return out;
}
/** تطبيق المشكلة المعتمدة: صافي المستلم = الفعلي، والنقص يعود متبقياً (يُرسل كشحنة تابعة) — داخل القفل */
function applyReceiptIssue_(row, user) {
  const f = findRequest_(str_(row.RequestID));
  let req = mapRequest_(f.row);
  preserveReceivedLegs_(req);
  const si = tableWithCols_('ShipmentItems');
  const line = si.rows.filter(function (r) { return str_(r.RequestID) === req.id && Number(r.Batch) === Number(row.Batch) && str_(r.ItemName) === str_(row.ItemName); })[0];
  if (!line) throw new Error('ERR_NOT_FOUND');
  setMany_(si, [{ row: line, obj: { ReceivedQty: Number(row.ActualQty) || 0, ShortQty: (Number(line.ShortQty) || 0) + (Number(row.ShortQty) || 0) } }]);
  delete MEMO_.sitems;
  const ri = tableWithCols_('RequestItems');
  const it = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id && str_(r.ItemName) === str_(row.ItemName); })[0];
  if (it) {
    const total = si.rows.filter(function (x) { return str_(x.RequestID) === req.id && str_(x.ItemName) === str_(row.ItemName) && x.ReceivedQty !== '' && x.ReceivedQty !== null; })
      .reduce(function (a, x) { return a + (Number(x.ReceivedQty) || 0); }, 0);
    setMany_(ri, [{ row: it, obj: stampPrice_(it, { ReceivedQty: total }, receivePrices_()) }]);
  }
  if (req.status === ST.RECEIVED || req.status === ST.SENT) setCells_(f.t, f.row, { Status: ST.PREP, ReceivedAt: '' });
  resetMemo_();
  const msg = '⚠️ اعتُمد نقص ' + str_(row.ItemName) + ' ×' + row.ShortQty + ' من الشحنة ' + row.Batch + ' — يُرسل تلقائياً كشحنة «ناقص — تابعة للشحنة ' + row.Batch + '»';
  append_('Comments', { Timestamp: new Date(), RequestID: req.id, Author: user.name, Role: user.role, Message: msg });
  logAction_(req.id, msg, user.name);
  return req;
}
function riDecide_(user, id, decision, note, stage) {
  note = clean_(note, 1000);
  if (decision !== 'approve' && decision !== 'reject') throw new Error('ERR_BAD_ACTION');
  if (decision === 'reject' && !note) throw new Error('ERR_REASON_REQUIRED');
  let out = {}, req, row0;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('ReceiptIssues');
    const row = t.rows.filter(function (r) { return str_(r.IssueID) === str_(id); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    req = mapRequest_(findRequest_(str_(row.RequestID)).row);
    if (stage === 'proc' && user.screen === 'procurement' && !deptMatch_(userDept_(user), req.department)) throw new Error('ERR_FORBIDDEN');
    const want = stage === 'proc' ? RI_ST.OPEN : RI_ST.FINANCE;
    if (str_(row.Status) !== want) throw new Error('ERR_CONFLICT');
    const now = new Date(), stamp = stage === 'proc' ? { DecidedAt: now, DecidedBy: user.name, DecisionNote: note } : { FinanceAt: now, FinanceBy: user.name, FinanceNote: note };
    let status;
    if (decision === 'reject') status = RI_ST.REJECTED;
    else if (stage === 'proc' && (Number(row.Value) || 0) > riLimit_()) status = RI_ST.FINANCE;
    else status = RI_ST.APPROVED;
    setCells_(t, row, Object.assign({ Status: status }, stamp));
    if (status === RI_ST.APPROVED) applyReceiptIssue_(row, user);
    else logAction_(req.id, (status === RI_ST.REJECTED ? 'رفض مشكلة استلام ' : 'اعتمد التموين مشكلة استلام — بانتظار المالية ') + str_(row.IssueID) + ' (' + str_(row.ItemName) + ')' + (note ? ' — ' + note : ''), user.name);
    row0 = row; out = { id: str_(row.IssueID), status: status };
  });
  // الإشعارات بعد القفل
  const sub = function (ar) { return ar + ' · ' + req.id + ' (' + str_(row0.ItemName) + ')'; };
  if (out.status === RI_ST.FINANCE) { nk_('receipt_issue'); notifyPerm_('finance', sub('مشكلة استلام بانتظار اعتماد المالية (فوق ' + riLimit_() + ' ر.س)'), mailMsg_({ order: ['ar'], id: req.id, req: req, ar: { title: 'مشكلة استلام بانتظار اعتمادك', lead: 'اعتمدها التموين (' + user.name + ') والقيمة فوق الحد.', btn: 'افتح الطلب' } })); }
  else { nk_('receipt_issue'); notifyUser_(str_(row0.CreatedBy), sub(out.status === RI_ST.APPROVED ? 'اعتُمد تصحيح الاستلام — الناقص يُرسل تلقائياً' : 'رُفض تصحيح الاستلام'), mailMsg_({ order: ['ar'], id: req.id, req: req, ar: { title: out.status === RI_ST.APPROVED ? 'اعتُمد تصحيح الاستلام' : 'رُفض تصحيح الاستلام', lead: out.status === RI_ST.APPROVED ? 'تعدّل المستلم الفعلي، والناقص يُرسل لك كشحنة تابعة.' : 'السبب: ' + note, btn: 'افتح الطلب' } })); }
  if (out.status === RI_ST.APPROVED) { nk_('receipt_issue'); notifyProcurement_(req.department, sub('ناقص بحاجة للإرسال كشحنة تابعة'), mailMsg_({ order: ['ar'], id: req.id, req: req, ar: { title: 'ناقص معتمد بحاجة للإرسال', lead: str_(row0.ItemName) + ' ×' + row0.ShortQty + ' — يظهر الآن متبقياً في الطلب، أرسله كشحنة تابعة للشحنة ' + row0.Batch + '.', btn: 'افتح الطلب' } })); }
  return out;
}
function decideReceiptIssue_(user, id, decision, note) { return riDecide_(user, id, decision, note, 'proc'); }
function financeReceiptIssue_(user, id, decision, note) { return riDecide_(user, id, decision, note, 'finance'); }
/** تبويب «طلبات فيها مشكلة»: التموين (قسمه) + أصحاب receipt_audit / finance */
function getReceiptIssues_(user) {
  const reqs = {};
  requestRows_().forEach(function (r) { const m = mapRequest_(r); reqs[m.id] = m; });
  const dept = user.screen === 'procurement' ? userDept_(user) : '';
  return { limit: riLimit_(), days: riDays_(), issues: read_('ReceiptIssues').rows.filter(function (r) { const q = reqs[str_(r.RequestID)]; return str_(r.IssueID) && q && deptMatch_(dept, q.department); })
    .map(function (r) { return mapRcptIssue_(r, reqs); })
    .sort(function (a, b) { const o = function (x) { return x.status === RI_ST.OPEN ? 0 : x.status === RI_ST.FINANCE ? 1 : 2; }; return o(a) - o(b) || toMs_(b.createdAt) - toMs_(a.createdAt); }) };
}

/* =====================================================================
 *  الأقسام: أسنان / جلدية — المستهلكات والتموين والطلبات مصنفة بالقسم
 * ===================================================================== */
const DEPTS = ['أسنان', 'جلدية'];
function normDept_(v) {
  v = str_(v).toLowerCase();
  if (/dent|أسنان|اسنان/.test(v)) return 'أسنان';
  if (/derm|جلد|skin/.test(v)) return 'جلدية';
  return '';
}
/** قسم العيادة من نوعها (Dentistry / Dermatology) أو اسمها — التعقيم وغيره بلا قسم (مشترك) */
function clinicDept_(name) {
  if (!MEMO_.cDept) {
    MEMO_.cDept = {};
    getClinics_().forEach(function (c) { MEMO_.cDept[c.name] = normDept_(c.type) || normDept_(c.name); });
  }
  name = str_(name);
  return name in MEMO_.cDept ? MEMO_.cDept[name] : normDept_(name);
}
/** قسم المستخدم من تبويب Users (يُقرأ كل مرة حتى ينعكس تعديل الأدمن فوراً) */
function userDept_(user) {
  const r = read_('Users').rows.filter(function (u) { return str_(u.Name) === user.name; })[0];
  return r ? normDept_(r.Department) : '';
}
/* =====================================================================
 *  نطاق الفرع: مستخدم إداري (مثل «مدير فرع») عنده Branch في تبويب Users يرى بيانات فرعه فقط —
 *  الطلبات، التقارير، المتابعة، المعمل، الشكاوى، العهدة. الفرع يؤخذ من السجل نفسه (فرع الطلب/الإرسالية)
 *  لا من الطبيب، فالطبيب الذي يعمل في الفرعين يظهر طلبه لمدير الفرع الذي طُلب منه.
 * ===================================================================== */
let SCOPE_BRANCH_ = '';
function userBranch_(user) {
  const r = read_('Users').rows.filter(function (u) { return str_(u.Name) === user.name; })[0];
  return r ? str_(r.Branch) : '';
}
function applyScope_(user) {
  // مدير التشغيل يتابع كل الفروع دائماً — لا يُحصر بفرع حتى لو بقي فرع قديم مسجّلاً في حسابه
  SCOPE_BRANCH_ = MGMT_SCREENS.indexOf(user.screen) !== -1 && user.screen !== 'admin' && str_(user.role) !== OPS_ROLE_ ? userBranch_(user) : '';
  user.branch = SCOPE_BRANCH_;
  PRICE_VIEW_ = userPriceView_(user);
  NO_PRICES_ = PRICE_VIEW_ === 'none';
  if (NO_PRICES_) user.noPrices = true;
  if (PRICE_GATED_.indexOf(user.screen) !== -1) user.priceView = PRICE_VIEW_;
  // سماح مؤقت من الأدمن: حساب التموين يرى تبويب المالية (اطلاع وتصدير فقط) طول فترة السماح
  if (user.screen === 'procurement' && finExportOk_(user.name)) user.finView = true;
}
/** ما يفتحه سماح المالية لحساب التموين: قراءة صفحة المالية وتقرير الطبيب وتصدير الحسبة — بدون أي تعديل */
const FIN_VIEW_FNS_ = { getFinance: 1, getDoctorTypes: 1, getDoctorReport: 1, getDoctorCharges: 1, getPriceList: 1, getReportDoctors: 1 };
function finViewCall_(user, fn) {
  if (!user.finView || !FIN_VIEW_FNS_[fn]) return false;
  PRICE_VIEW_ = 'all'; NO_PRICES_ = false; // المالية بالمبالغ (لهذه القراءات فقط)
  return true;
}
/* =====================================================================
 *  أسعار الطبيب: الأطباء لا يرون أي سعر أو قيمة إلا بمنح من الإدارة التنفيذية أو الجودة أو المالية
 *  (صلاحية «أسعار الأطباء» — صفحة «أسعار الأطباء»، أو الأدمن من شاشة المستخدمين، أو عمود Users.PriceView)
 *  القيم: «يرى الأسعار» أو «بدون أسعار» (الافتراضي). الأسعار المحجوبة لا تصل لمتصفح الطبيب أصلاً
 * ===================================================================== */
let PRICE_VIEW_ = 'all';
function parsePriceView_(v) {
  v = str_(v);
  if (!v) return '';
  if (v === 'all' || v === 'none') return v;
  if (/بدون|none|لا يرى|^لا$|no/i.test(v)) return 'none';
  return /يرى|كل|all|نعم|yes/i.test(v) ? 'all' : 'none'; // القيم القديمة (المستهلكات/الماتيريال فقط) تُعامل «بدون أسعار»
}
const PRICE_VIEW_LABEL_ = { all: 'يرى الأسعار', none: 'بدون أسعار' };
const PRICE_GATED_ = ['doctor', 'branch']; // أدوار لا ترى أي سعر إلا بمنح صريح
// التمريض والهاوس كيبر (ومسؤول التعقيم والأشعة): لا يصلهم أي سعر أو قيمة أبداً — حتى بمنح
const PRICE_NEVER_ = ['nurse', 'housekeeper'];
function userPriceView_(user) {
  if (PRICE_NEVER_.indexOf(user.screen) !== -1) return 'none';
  if (PRICE_GATED_.indexOf(user.screen) === -1) return 'all';
  const r = read_('Users').rows.filter(function (u) { return str_(u.Name) === user.name; })[0];
  return (r && parsePriceView_(r.PriceView)) || 'none';
}
function priceVisible_() { return PRICE_VIEW_ === 'all'; }
/** صفحة «أسعار الأطباء»: حسابات الأطباء ومن يرى الأسعار */
function getDoctorPriceAccess_(user) {
  return getUsers_().filter(function (u) { return PRICE_GATED_.indexOf(u.screen) !== -1; }).map(function (u) {
    if (u.screen === 'branch') return { name: u.name, doctor: u.name, branch: u.branch, department: '', role: 'branch', allowed: u.priceView === 'all' };
    const i = surveyDoctorInfo_(u);
    return { name: u.name, doctor: i.doctor, branch: i.branch, department: u.department || '', role: 'doctor', allowed: u.priceView === 'all' };
  }).filter(function (d) { return inScope_(d.branch) || !d.branch; }).sort(function (a, b) { return a.doctor.localeCompare(b.doctor); });
}
function setDoctorPriceAccess_(user, name, allow) {
  name = str_(name);
  const t = read_('Users');
  const row = t.rows.filter(function (r) { return str_(r.Name) === name && PRICE_GATED_.indexOf(roleScreen_(r.Role)) !== -1; })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  setCells_(t, row, { PriceView: PRICE_VIEW_LABEL_[allow ? 'all' : 'none'] });
  logAction_('', (allow ? 'منح الأسعار لـ: ' : 'حجب الأسعار عن: ') + name, user.name);
  return getDoctorPriceAccess_(user);
}
/* =====================================================================
 *  طبيب/طبيبة الجلدية: اطلاع واعتماد فقط بدون أي سعر أو قيمة
 *  القسم من Users.Department للحساب، وإلا من عيادات الطبيب المرتبط به (كلها جلدية)
 * ===================================================================== */
let NO_PRICES_ = false;
function doctorIsDerma_(user) {
  const dp = userDept_(user);
  if (dp) return dp === 'جلدية';
  const docs = allDoctors_().filter(function (d) { return isMyDoctor_(user, d.name); });
  return docs.length > 0 && docs.every(function (d) { return clinicDept_(d.clinic) === 'جلدية'; });
}
const PRICE_KEYS_ = { returned: 1, receivedGross: 1, custodyTotal: 1, price: 1, priceIssue: 1, total: 1, value: 1, avgValue: 1, cost: 1, repairCost: 1, lossValue: 1, activeValue: 1, badPrices: 1, unpriced: 1, lineValue: 1, unitPrice: 1 };
function stripPrices_(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(stripPrices_);
  const o = {};
  for (const k in v) if (Object.prototype.hasOwnProperty.call(v, k) && !PRICE_KEYS_[k]) o[k] = stripPrices_(v[k]);
  return o;
}
/** فرع صالح من تبويب Clinics (أو فارغ) */
function validBranch_(b) { b = str_(b); return b && getBranches_().indexOf(b) !== -1 ? b : ''; }
function inScope_(branch) { return !SCOPE_BRANCH_ || str_(branch) === SCOPE_BRANCH_; }
function reqBranch_(r) { return str_(r.Branch) || clinicBranch_(r.Clinic); }
/** أرقام الطلبات الظاهرة في النطاق (للشكاوى والتراجعات) */
function scopedRequestIds_() {
  if (!SCOPE_BRANCH_) return null;
  const ids = {};
  requestRows_().forEach(function (r) { ids[str_(r.RequestID)] = true; });
  return ids;
}

/** هل يخص الطلب قسم المستخدم؟ (بلا قسم = للجميع) */
function deptMatch_(userDept, reqDept) { return !userDept || !reqDept || userDept === reqDept; }
/** إيميل للتموين: حسابات القسم نفسه + حسابات التموين العامة (بلا قسم) */
function notifyProcurement_(dept, subject, body) {
  deliver_(read_('Users').rows.filter(function (u) {
    return roleScreen_(u.Role) === 'procurement' && deptMatch_(normDept_(u.Department), dept);
  }), subject, body);
}

function userClinics_(user) {
  return user.clinic ? user.clinic.split(',').map(function (s) { return s.trim(); }).filter(String) : [];
}

/* =====================================================================
 *  بيانات مرجعية
 * ===================================================================== */

function getClinics_() {
  return read_('Clinics').rows.filter(function (r) { return str_(r.ClinicName); })
    .map(function (r) { return { name: str_(r.ClinicName), branch: str_(r.Branch), type: str_(r.Type) }; });
}

/** كل الفروع المعرّفة في تبويب Clinics (بدون تكرار، بترتيب ظهورها) */
/** الفروع: المضافة من الإعدادات (Settings ← Branches، لفرع جديد قبل عياداته) + فروع العيادات */
const BRANCHES_KEY_ = 'Branches';
function extraBranches_() { return str_(getSetting_(BRANCHES_KEY_, '')).split(/[,،]/).map(str_).filter(String); }
function getBranches_() {
  const out = extraBranches_().slice();
  getClinics_().forEach(function (c) { if (c.branch && out.indexOf(c.branch) === -1) out.push(c.branch); });
  return out;
}
/** إضافة/حذف فرع (الأدمن) — لا يُحذف فرع له عيادات */
function saveBranch_(user, name, remove) {
  name = clean_(name, 60);
  if (!name || /[,،]/.test(name)) throw new Error('ERR_REQUIRED');
  withLock_(function () {
    resetMemo_();
    const list = extraBranches_();
    if (remove) {
      if (getClinics_().some(function (c) { return c.branch === name; })) throw new Error('ERR_BRANCH_IN_USE');
      const i = list.indexOf(name); if (i === -1) throw new Error('ERR_NOT_FOUND'); list.splice(i, 1);
    } else {
      if (getBranches_().indexOf(name) !== -1) throw new Error('ERR_EXISTS');
      list.push(name);
    }
    const t = freshTable_('Settings'), row = t.rows.filter(function (r) { return str_(r.Key) === BRANCHES_KEY_; })[0];
    if (row) setCells_(t, row, { Value: list.join(', ') });
    else append_('Settings', { Key: BRANCHES_KEY_, Value: list.join(', '), Notes: 'فروع مضافة يدوياً (فرع جديد قبل تسجيل عياداته) — تُدار من الإعدادات' });
    logAction_('', (remove ? 'حذف فرع: ' : 'إضافة فرع: ') + name, user.name);
  });
  resetMemo_();
  return getBranches_();
}
/** فروع الطبيب: المحددة في سجله (Doctors ← Branches)، وإلا فروع عياداته */
function doctorBranches_(name) {
  if (!MEMO_.docBr) {
    MEMO_.docBr = {};
    read_('Doctors').rows.forEach(function (r) {
      const n = str_(r.DoctorName); if (!n) return;
      let list = str_(r.Branches).split(/[,،]/).map(str_).filter(String);
      const explicit = list.length > 0;
      if (!list.length) str_(r.Clinic).split(/[,،]/).map(str_).filter(String).forEach(function (c) { const b = clinicBranch_(c); if (b && list.indexOf(b) === -1) list.push(b); });
      MEMO_.docBr[n] = { list: list, explicit: explicit };
    });
  }
  return MEMO_.docBr[str_(name)] || { list: [], explicit: false };
}

/** اسم العرض في التقارير: العيادة المتكررة بنفس الاسم في أكثر من فرع تُميَّز بفرعها (مثل «Sterilization — بريدة») */
function clinicKey_(clinic, branch) {
  if (!MEMO_.cDup) {
    MEMO_.cDup = {};
    const seen = {};
    getClinics_().forEach(function (c) { if (seen[c.name] !== undefined && seen[c.name] !== c.branch) MEMO_.cDup[c.name] = true; seen[c.name] = c.branch; });
  }
  clinic = str_(clinic);
  return clinic && branch && MEMO_.cDup[clinic] ? clinic + ' — ' + branch : clinic;
}

/** فرع العيادة الافتراضي (للطلبات القديمة التي لم يُحفظ فيها فرع) */
function clinicBranch_(clinic) {
  if (!MEMO_.cBranch) {
    MEMO_.cBranch = {};
    getClinics_().forEach(function (c) { MEMO_.cBranch[c.name] = c.branch; });
  }
  return MEMO_.cBranch[str_(clinic)] || '';
}

/**
 * رقم من خلية شيت: يرفض التواريخ (Sheets يحوّل «3/8» إلى تاريخ، و Number(تاريخ) = رقم ضخم بالملي ثانية)
 * ويقبل النصوص مثل «1,250.50 ر.س» والأرقام العربية.
 */
function num_(v) {
  if (v === null || v === undefined || v === '' || isDate_(v)) return NaN;
  if (typeof v === 'number') return v;
  const m = latinDigits_(String(v)).replace(/[٬,\s]/g, '').replace(/٫/g, '.').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN; // أول رقم في النص («1250.50ر.س» → 1250.5)
}
const CLINIC_ONLY_LABEL = 'مستهلكات عيادة';
const PRICE_MAX = 1000000; // أي سعر أعلى من مليون ريال للوحدة يُعد خطأ إدخال
/** سعر صالح أو null (فارغ/تاريخ/نص غير رقمي/سالب/غير منطقي) */
function price_(v) {
  const n = num_(v);
  return n >= 0 && n <= PRICE_MAX ? round2_(n) : null;
}
function priceProblem_(v) {
  if (v === '' || v === null || v === undefined) return '';
  if (isDate_(v)) return 'date';
  const n = num_(v);
  if (isNaN(n)) return 'text';
  if (n < 0) return 'negative';
  if (n > PRICE_MAX) return 'too_big';
  return '';
}

function getCatalog_(withPrice) {
  const seen = {}, aliases = {};
  const rows = read_('ItemsCatalog').rows;
  rows.forEach(function (r) {
    const a = str_(r.AliasOf), n = str_(r.ItemName);
    if (a && n && str_(r.FreeStatus) !== FREE_ST.NO) (aliases[a.toLowerCase()] = aliases[a.toLowerCase()] || []).push(n);
  });
  return rows.filter(function (r) {
    const n = str_(r.ItemName);
    if (!n || seen[n.toLowerCase()]) return false;
    if (str_(r.AliasOf) || str_(r.FreeStatus) === FREE_ST.NO) return false; // اسم بديل أو صنف حر مرفوض: ليس صنفاً مستقلاً
    seen[n.toLowerCase()] = true;
    return true;
  }).map(function (r) {
    const o = { name: str_(r.ItemName), commercial: str_(r.CommercialName), category: str_(r.Category) };
    const ty = str_(r.ItemType);
    if (ty !== ITEM_TYPES_[0] && ITEM_TYPES_.indexOf(ty) !== -1) o.type = ty;
    const al = aliases[o.name.toLowerCase()]; if (al) o.aliases = al;
    if (str_(r.Category) === FREE_CATEGORY_ && str_(r.FreeStatus) !== FREE_ST.OK) o.freePending = true;
    if (isAssetOwnership_(r.Ownership)) { o.asset = true; o.serialized = isYes_(r.Serialized); }
    const dp = normDept_(r.Department); if (dp) o.dept = dp;
    if (isYes_(r.Exempt)) o.exempt = true;
    const ml = monthLimitOf_(r.MonthlyLimit); if (ml) o.monthLimit = ml; // حد الصنف الشهري لكل طبيب
    const mq = monthLimitOf_(r.MinQty); if (mq > 1) o.minQty = mq; // أقل كمية للطلب
    // withPrice = 'raw': حسبة داخلية (تثبيت سعر الاستلام…) بالسعر الحقيقي مهما كان دور من نفّذ العملية — لا يُرسل للمتصفح
    if (withPrice && withPrice !== 'raw' && !priceVisible_()) o.priceHidden = true;
    else if (withPrice) {
      o.price = price_(r.Price) || 0;
      const issue = priceProblem_(r.Price);
      if (issue) o.priceIssue = issue;
    }
    return o;
  });
}

function getRoles_() {
  return read_('Roles').rows.filter(function (r) { return str_(r.RoleName); })
    .map(function (r) {
      const screen = str_(r.Screen);
      const o = { name: str_(r.RoleName), screen: screen };
      o.custom = !!str_(r.Permissions) && screen !== 'admin';
      o.perms = rolePerms_(screen, r.Permissions);
      if (MGMT_SCREENS.indexOf(screen) === -1) o.operational = true; // شاشة تشغيلية + ما يُمنح لأي دور
      return o;
    });
}

/** صلاحيات دور: الأدمن كل شيء؛ وإلا المحفوظ في عمود Permissions (أو «none»)، وإلا الافتراضي لشاشته */
function rolePerms_(screen, stored) {
  if (screen === 'admin') return PERMS.slice();
  const v = str_(stored);
  // الأدوار التشغيلية: فقط ما يُمنح لأي دور (مثل تنبيهات مشاكل الاستلام)
  if (MGMT_SCREENS.indexOf(screen) === -1) return v && v !== '*' && v !== 'none' ? v.split(/[,،\s]+/).filter(function (p) { return GRANTABLE_ALL_.indexOf(p) !== -1; }) : [];
  if (v === 'none') return [];
  if (!v || v === '*') return (DEFAULT_PERMS[screen] || []).slice();
  return v.split(/[,،\s]+/).filter(function (p) { return PERMS.indexOf(p) !== -1; });
}

/** هل يوجد حساب واحد على الأقل بدور شاشته admin؟ */
function hasAdmin_() {
  return read_('Users').rows.some(function (u) { return str_(u.Name) && roleScreen_(u.Role) === 'admin'; });
}

/** صلاحيات المستخدم الحالي. قبل إنشاء أي حساب أدمن تبقى الإدارة التنفيذية بكل الصلاحيات (حتى لا يُقفل النظام) */
function permsOf_(user) {
  if (MGMT_SCREENS.indexOf(user.screen) === -1) {
    const ro = read_('Roles').rows.filter(function (x) { return str_(x.RoleName) === str_(user.role); })[0];
    return rolePerms_(user.screen, ro ? ro.Permissions : '');
  }
  // الإدارة التنفيذية (أو لوحة المؤشرات القديمة) بكل الصلاحيات ما دام لا يوجد أدمن
  if ((user.screen === 'executive' || user.screen === 'dashboard') && !hasAdmin_()) return PERMS.slice();
  const r = read_('Roles').rows.filter(function (x) { return str_(x.RoleName) === str_(user.role); })[0];
  return rolePerms_(user.screen, r ? r.Permissions : '');
}

/**
 * مدير التشغيل: شاشة الإدارة التنفيذية بصلاحيات تشغيلية ويرى الأسعار (مدير الفرع لا يرى الأسعار إلا بمنح).
 * يُضاف مرة واحدة من خطوات التجهيز (لو حذفه الأدمن لا يرجع)، والأدمن يعدّل صلاحياته من «الأدوار والشاشات».
 * فرع في حسابه (Users.Branch) = يرى فرعه فقط، وفارغ = كل الفروع.
 */
const OPS_ROLE_ = 'مدير التشغيل';
const OPS_PERMS_ = ['overview', 'reports', 'monitor', 'doctors_live', 'lab_view', 'assets', 'boxes', 'complaints', 'notices', 'maint'];
function ensureOpsRole_() {
  if (read_('Roles').rows.some(function (r) { return str_(r.RoleName) === OPS_ROLE_; })) return;
  withLock_(function () {
    if (freshTable_('Roles').rows.some(function (r) { return str_(r.RoleName) === OPS_ROLE_; })) return;
    append_('Roles', { RoleName: OPS_ROLE_, Screen: 'executive', Permissions: OPS_PERMS_.join(',') });
  });
}
/** أدوار الإدارة الأساسية (جودة / مالية / تنفيذي / أدمن) تُضاف لتبويب Roles إن لم تكن موجودة، لتظهر عند إنشاء المستخدمين */
function ensureMgmtRoles_() {
  const have = {};
  read_('Roles').rows.forEach(function (r) { if (str_(r.RoleName)) have[str_(r.RoleName)] = str_(r.Screen); });
  const missing = [['جودة', 'quality'], ['مالية', 'finance'], ['تنفيذي', 'executive'], ['أدمن', 'admin'], ['المعمل', 'lab'], ['مدير فرع', 'branch'], ['هاوس كيبر', 'housekeeper'], ['مسؤول التعقيم', 'housekeeper'], ['مسؤول الأشعة', 'housekeeper'], ['صيانة', 'maintenance']].filter(function (d) {
    // لا نضيف «جودة» إن كان «جوده» موجوداً، ولا أي دور شاشته موجودة مسبقاً باسم آخر
    if (have[d[0]] !== undefined || (d[0] === 'جودة' && have['جوده'] !== undefined) || (d[0] === 'مالية' && have['ماليه'] !== undefined)) return false;
    if (d[1] === 'housekeeper') return true; // أدوار الفرع (هاوس كيبر / التعقيم / الأشعة) تُضاف كلٌّ باسمه
    return !Object.keys(have).some(function (n) { return have[n] === d[1]; });
  });
  if (!missing.length) return;
  withLock_(function () {
    const now = {};
    read_('Roles').rows.forEach(function (r) { now[str_(r.RoleName)] = true; });
    missing.forEach(function (d) { if (!now[d[0]]) append_('Roles', { RoleName: d[0], Screen: d[1] }); });
  });
}

/**
 * ترقية الأدوار القديمة مرة واحدة: كانت الجودة والتنفيذي على شاشة admin والمالية على dashboard.
 * تُفصل الآن (جودة ← quality، تنفيذي ← executive، مالية ← finance) ويُضاف دور «أدمن».
 * الصف الذي فيه Permissions محفوظة يُعتبر مقصوداً ولا يُمس.
 */
const LEGACY_ROLE_MAP_ = { 'جودة|admin': 'quality', 'جوده|admin': 'quality', 'جودة|dashboard': 'quality', 'جوده|dashboard': 'quality',
  'تنفيذي|admin': 'executive', 'تنفيذي|dashboard': 'executive', 'إدارة تنفيذية|admin': 'executive', 'إدارة تنفيذية|dashboard': 'executive',
  'ادارة تنفيذية|admin': 'executive', 'ادارة تنفيذية|dashboard': 'executive',
  'مالية|dashboard': 'finance', 'ماليه|dashboard': 'finance', 'مالية|admin': 'finance', 'ماليه|admin': 'finance' };
function migrateRoles_() {
  const legacy = function (r) { return !str_(r.Permissions) && LEGACY_ROLE_MAP_[str_(r.RoleName) + '|' + str_(r.Screen)]; };
  ensureMgmtRoles_();
  if (!read_('Roles').rows.some(legacy)) return;
  withLock_(function () {
    const t = read_('Roles');
    t.rows.forEach(function (r) { const to = legacy(r); if (to) setCells_(t, r, { Screen: to }); });
    if (!read_('Roles').rows.some(function (r) { return str_(r.Screen) === 'admin'; })) append_('Roles', { RoleName: 'أدمن', Screen: 'admin', Permissions: '*' });
    logAction_('', 'فصل الأدوار: الجودة / الإدارة التنفيذية / المالية / الأدمن', 'النظام');
  });
}

/* =====================================================================
 *  الطلبات السابقة بأثر رجعي (مؤقتة): الممرضة تُدخل طلبات قديمة استُلمت قبل النظام
 *  متاحة حتى BACKDATE_UNTIL_DEFAULT_ — أو حتى تاريخ Settings.BackdateUntil (YYYY-MM-DD)، و«off» يقفلها فوراً
 *  الطلب يُسجَّل «تم الاستلام» بتاريخه ويُعلَّم Backdated، ولا يدخل في مؤشرات الأزمنة والتأخير
 * ===================================================================== */
const BACKDATE_UNTIL_DEFAULT_ = '2026-11-04';
const BACKDATE_MAX_DAYS_ = 400;
function backdateUntil_() {
  let v = getSetting_('BackdateUntil', BACKDATE_UNTIL_DEFAULT_);
  if (v instanceof Date) v = riyadh_(v.getTime()).slice(0, 10);
  v = str_(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return '';
  return riyadh_(Date.now()).slice(0, 10) <= v ? v : '';
}

function passwordChangeRecommended_(row) {
  // An initial/admin-assigned password is not a self-service password change.
  return !!row && (!row.PasswordChangedAt || verifyPassword_(row.Password, '1234'));
}

function getConfig_(user) {
  const account = read_('Users').rows.filter(function (r) { return str_(r.Name) === user.name; })[0];
  user.passwordChangeRecommended = passwordChangeRecommended_(account);
  // كل العيادات متاحة للجميع في «مستهلكات عيادة» (مثل طلبات التعقيم لأي فرع)؛ عيادات المستخدم تُعرض أولاً
  user.department = userDept_(user);
  if (user.screen === 'procurement') user.finExport = !!user.finView; // سماح مؤقت من الأدمن لتبويب المالية (والتصدير)
  return {
    user: user,
    clinics: getClinics_(),
    myClinics: userClinics_(user),
    branches: getBranches_(),
    catalog: getCatalog_(user.screen !== 'nurse'),
    roles: (user.perms || []).indexOf('users') !== -1 ? getRoles_() : [],
    hasAdmin: (user.perms || []).indexOf('users') !== -1 ? hasAdmin_() : true,
    returnHistoryEnabled: returnHistoryOpen_(),
    backdateUntil: user.screen === 'nurse' && !user.hk ? backdateUntil_() : '', // الهاوس كيبر: بلا طلبات بأثر رجعي
    orderRules: getOrderRules_(user),
    serverTime: new Date()
  };
}

/** تطبيع نص للمقارنة: مسافات، حالة الأحرف، والتشكيل */
function t0len_(t) { return t && t.length >= 6; } // جزء ملتصق طويل بما يكفي لتجنب التطابق العشوائي

function norm_(v) {
  return str_(v).toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/\s+/g, ' ')
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
}

// مرادفات التخصصات حتى يتطابق "أسنان" مع "Dental" وهكذا
const SPECIALTY_ALIASES_ = [
  ['اسنان', 'dental', 'dentistry', 'dent'],
  ['جلديه', 'derma', 'dermatology', 'skin', 'جلدية']
];
function specialtyKey_(v) {
  const n = norm_(v);
  if (!n) return '';
  for (let i = 0; i < SPECIALTY_ALIASES_.length; i++) {
    if (SPECIALTY_ALIASES_[i].some(function (a) { return n === a || n.indexOf(a) !== -1; })) return 'sp' + i;
  }
  return n;
}

/** كلمة تخصص مجردة (مثل "أسنان" أو "Dental Clinic") وليست اسم عيادة محددة */
function isSpecialtyWord_(n) {
  n = n.replace(/\b(clinic|clinics|dept|department)\b|عياده|عيادات|قسم/g, '').trim();
  return SPECIALTY_ALIASES_.some(function (a) { return a.indexOf(n) !== -1; });
}

/**
 * هل الطبيب يتبع هذه العيادة؟ عمود Clinic في Doctors يقبل:
 *  - فارغ → متاح لكل العيادات
 *  - اسم العيادة (أو عدة أسماء مفصولة بفاصلة)
 *  - نوع/تخصص العيادة (مثل "أسنان" أو "Dental") أو الفرع (مثل "Buraydah")
 * ويُقرأ أيضاً عمود اختياري Specialty / Type / التخصص إن وُجد.
 */
function doctorMatchesClinic_(d, clinic) {
  if (!clinic) return true;
  const targets = str_(d.clinic).split(/[,،]/).map(norm_).filter(String);
  const spec = specialtyKey_(d.specialty);
  if (!targets.length && !spec) return true;
  const cName = norm_(clinic.name);
  const cType = specialtyKey_(clinic.type) || specialtyKey_(clinic.name);
  const cBranch = norm_(clinic.branch);
  if (spec && cType && spec === cType) return true;
  return targets.some(function (tg) {
    return tg === cName || (cBranch && tg === cBranch) || (cType && isSpecialtyWord_(tg) && specialtyKey_(tg) === cType);
  });
}

/* ما يُحسب على الطبيب من طلباته (تحدده المالية): all = المستهلك والماتيريال · consumable · material */
// القاعدة: الطبيب عليه الماتيريال فقط — إلا إذا حددت المالية غير ذلك (الكل / المستهلك فقط)
const CHARGE_ = { all: 'الكل', consumable: 'مستهلك', material: 'ماتيريال' };
const CHARGE_DEFAULT_ = 'material';
function chargeOf_(v) { v = str_(v); return /^الكل$|^all$|both/i.test(v) ? 'all' : /^مستهلك$|consum/i.test(v) ? 'consumable' : /ماتيريال|material/i.test(v) ? 'material' : CHARGE_DEFAULT_; }
/** هل نوع الصنف (مستهلك/ماتيريال) يُحسب على طبيب بهذه الحسبة */
function charged_(charge, itemType) {
  if (!charge) charge = CHARGE_DEFAULT_; // طبيب بلا سجل: نفس القاعدة (الماتيريال)
  if (charge === 'all') return true;
  return (str_(itemType) || ITEM_TYPES_[0]) === CHARGE_[charge];
}
/** أطباء العيادة: من عيادته مكتوبة في عمود Clinic بسجله */
function clinicDoctors_(clinic) {
  return allDoctors_().filter(function (d) { return str_(d.clinic).split(/[,،]/).map(function (x) { return x.trim(); }).indexOf(clinic) !== -1; }).map(function (d) { return d.name; });
}
/** الممرضات المسؤولات عن الطبيب (Doctors ← NurseName، أكثر من اسم بفاصلة) */
function nurseList_(v) { return str_(v).split(/[,،]/).map(str_).filter(String); }
/** الأطباء الذين تطلب لهم ممرضة (هي ضمن NurseName) */
function nurseDoctors_(name) {
  return read_('Doctors').rows.filter(function (r) { return str_(r.DoctorName) && nurseList_(r.NurseName).indexOf(name) !== -1; }).map(function (r) { return str_(r.DoctorName); });
}
/** يجعل الممرضة مسؤولة عن هؤلاء الأطباء فقط (تُضاف لـ NurseName أو تُزال منه، ولا يتأثر غيرها) */
function setNurseDoctors_(name, doctors) {
  if (!Array.isArray(doctors)) return;
  const want = {};
  doctors.map(str_).filter(String).forEach(function (d) { want[d] = true; });
  const t = read_('Doctors'), ups = [];
  t.rows.forEach(function (r) {
    const dn = str_(r.DoctorName); if (!dn) return;
    const list = nurseList_(r.NurseName), has = list.indexOf(name) !== -1;
    if (want[dn] && !has) ups.push({ row: r, obj: { NurseName: list.concat([name]).join(', ') } });
    if (!want[dn] && has) ups.push({ row: r, obj: { NurseName: list.filter(function (n) { return n !== name; }).join(', ') } });
  });
  if (ups.length) setMany_(t, ups);
}
function allDoctors_() {
  return read_('Doctors').rows.filter(function (r) { return str_(r.DoctorName); }).map(function (r) {
    return {
      name: str_(r.DoctorName), clinic: str_(r.Clinic), nurse: str_(r.NurseName), subspecialty: str_(r.Subspecialty),
      billing: /عياد|clinic/i.test(str_(r.Billing || r['طريقة الحسبة'])) ? 'clinic' : 'box',
      specialty: str_(r.Specialty || r.Type || r['التخصص'] || r['النوع']),
      charge: chargeOf_(r.ChargeTypes)
    };
  });
}

/** أطباء «على حساب طبيب» عند إرسال جهاز/أداة: طبيب الطلب وأطباء عيادته أولاً ثم الباقي */
function getAssetDoctors_(user, requestId) {
  const req = mapRequest_(findRequest_(requestId).row);
  const all = allDoctors_();
  const near = all.filter(function (d) { return d.clinic.split(/[,،]/).map(function (x) { return x.trim(); }).indexOf(req.clinic) !== -1; }).map(function (d) { return d.name; });
  const names = [req.doctor].concat(near, all.map(function (d) { return d.name; })).filter(function (n, i, a) { return n && a.indexOf(n) === i; });
  return { doctor: req.doctor, doctors: names };
}
function getDoctors_(user, clinicFilter, opts) {
  clinicFilter = str_(clinicFilter);
  if (opts && opts.all) {
    // كل الأطباء (الطبيب يتنقل بين العيادات) — المرتبطون بالعيادة المختارة أولاً
    const cl = getClinics_().filter(function (c) { return c.name === clinicFilter; })[0] || null;
    return allDoctors_().map(function (d) {
      return { name: d.name, clinic: d.clinic, nurse: d.nurse, subspecialty: d.subspecialty || d.specialty, here: !!cl && !!(str_(d.clinic) || d.specialty) && doctorMatchesClinic_(d, cl),
        mine: !!user && nurseList_(d.nurse).indexOf(user.name) !== -1 };
    });
  }
  const clinic = getClinics_().filter(function (c) { return c.name === clinicFilter; })[0] ||
    (clinicFilter ? { name: clinicFilter, type: '', branch: '' } : null);
  let list = allDoctors_().filter(function (d) { return doctorMatchesClinic_(d, clinic); });
  // بدون عيادة: أطباء عيادات الممرضة فقط (إن كانت مقيّدة بعيادات)، وإلا كل الأطباء
  const mine = user ? userClinics_(user) : [];
  if (!clinic && mine.length) {
    const cs = getClinics_().filter(function (c) { return mine.indexOf(c.name) !== -1; });
    const inMine = list.filter(function (d) { return cs.some(function (c) { return doctorMatchesClinic_(d, c); }); });
    if (inMine.length) list = inMine;
  }
  return list.map(function (d) { return { name: d.name, clinic: d.clinic, nurse: d.nurse, subspecialty: d.subspecialty || d.specialty }; });
}

/** عيادة الطبيب (من تبويب Clinics) — تُفضَّل عيادات المستخدم إن وُجدت؛ '' إن لم تتضح */
function doctorClinic_(user, doctor) {
  const d = allDoctors_().filter(function (x) { return x.name === doctor; })[0];
  if (!d) return '';
  const mine = userClinics_(user);
  const cs = getClinics_().filter(function (c) { return doctorMatchesClinic_(d, c) && str_(d.clinic || d.specialty); });
  const pick = cs.filter(function (c) { return mine.indexOf(c.name) !== -1; })[0] || (mine.length ? null : cs[0]);
  return pick ? pick.name : (mine.length === 1 ? mine[0] : '');
}

/** البكج المعتاد: من تبويب DoctorProfiles إن وُجد، وإلا من آخر 10 طلبات للطبيب */
function getDoctorProfile_(user, doctor) {
  doctor = str_(doctor);
  if (!doctor) return [];
  const ps = ss_().getSheetByName('DoctorProfiles');
  if (ps && ps.getLastRow() > 1) {
    const rows = ps.getDataRange().getValues().slice(1)
      .filter(function (r) { return str_(r[0]) === doctor && str_(r[1]); })
      .map(function (r) { return { item: str_(r[1]), qty: Number(r[2]) || 1 }; });
    if (rows.length) return rows;
  }
  const ids = requestRows_().filter(function (r) { return str_(r.Doctor) === doctor; })
    .sort(function (a, b) { return toMs_(b.Date) - toMs_(a.Date); })
    .slice(0, 10).map(function (r) { return str_(r.RequestID); });
  if (!ids.length) return [];
  const agg = {};
  read_('RequestItems').rows.forEach(function (r) {
    if (ids.indexOf(str_(r.RequestID)) === -1) return;
    const n = str_(r.ItemName);
    agg[n] = agg[n] || { item: n, count: 0, total: 0 };
    agg[n].count++;
    agg[n].total += Number(r.RequestedQty) || 0;
  });
  return Object.keys(agg).map(function (k) { return agg[k]; })
    .sort(function (a, b) { return b.count - a.count || a.item.localeCompare(b.item); })
    .slice(0, 20)
    .map(function (a) { return { item: a.item, qty: Math.max(1, Math.round(a.total / a.count)), times: a.count }; });
}

/* =====================================================================
 *  الطلبات
 * ===================================================================== */

function requestRows_() { return read_('Requests').rows.filter(function (r) { return str_(r.RequestID) && (!SCOPE_BRANCH_ || inScope_(reqBranch_(r))); }); }

/** الطلب كما يُعرض في الإيميل، أو null بدون خطأ */
function findRequestSafe_(id) { try { return mapRequest_(findRequest_(id).row); } catch (e) { return null; } }
function findRequest_(id) {
  id = str_(id);
  const t = read_('Requests');
  const row = t.rows.filter(function (r) { return str_(r.RequestID) === id; })[0];
  if (!row || (SCOPE_BRANCH_ && !inScope_(reqBranch_(row)))) throw new Error('ERR_NOT_FOUND');
  return { t: t, row: row };
}

function mapRequest_(r) {
  return {
    id: str_(r.RequestID), date: r.Date, clinic: str_(r.Clinic), branch: str_(r.Branch) || clinicBranch_(r.Clinic), doctor: str_(r.Doctor), flow: requestFlow_(r), flowSaved: !!str_(r.Flow),
    department: normDept_(r.Department) || clinicDept_(r.Clinic),
    nurse: str_(r.Nurse), type: str_(r.Type) ? (isEmergencyType_(r.Type) ? 'طارئ' : 'شهري') : '', status: str_(r.Status) || ST.NEW, approver: str_(r.Approver) === BRANCH_APPROVER_ ? 'branch' : '',
    submittedAt: r.SubmittedAt, prepAt: r.PrepAt, vendorWaitAt: r.VendorWaitAt,
    vendorReceivedAt: r.VendorReceivedAt, reviewAt: r.ReviewAt, reviewedAt: r.ReviewedAt,
    sentAt: r.SentAt, receivedAt: r.ReceivedAt, receiver: str_(r.ReceiverName), approvedAt: r.ApprovedAt,
    signature: str_(r.SignatureURL), receiptUrl: str_(r.ReceiptURL),
    rejectionReason: str_(r.RejectionReason),
    cancelReason: str_(r.CancelReason), cancelledAt: r.CancelledAt, cancelledBy: str_(r.CancelledBy), duplicateOf: str_(r.DuplicateOf),
    backdated: isBackdated_(r), exempt: isYes_(r.Exempt), orderMonth: orderMonthOf_(r.Type, r.SubmittedAt || r.Date), lateOrder: lateMonthly_(r),
    transferredFrom: str_(r.TransferredFrom), transferredAt: r.TransferredAt || '', transferredBy: str_(r.TransferredBy)
  };
}

/** صلاحية رؤية طلب معيّن */
function canSee_(user, req) {
  if (user.screen === 'nurse') return req.nurse === user.name;
  if (user.screen === 'doctor') return isMyDoctor_(user, req.doctor);
  if (user.screen === 'lab') return req.nurse === user.name; // طلبات مستهلكات المعمل التي رفعها فقط
  return true;
}

function queryRequests_(filters) {
  filters = filters || {};
  const byReq = itemsByRequest_();
  const reviewers = doctorAccounts_();
  return requestRows_().map(mapRequest_).filter(function (r) {
    if (filters.status && r.status !== filters.status) return false;
    if (filters.clinic && r.clinic !== filters.clinic) return false;
    if (filters.branch && r.branch !== filters.branch) return false;
    if (filters.nurse && r.nurse !== filters.nurse) return false;
    if (filters.doctorUser && !isMyDoctor_(filters.doctorUser, r.doctor)) return false;
    if (filters.month && (r.orderMonth || monthOf_(r.date)) !== filters.month) return false; // شهر الطلب: الشهري في شهر صرفه، الطارئ في شهر رفعه
    if (filters.recent && (r.status === ST.RECEIVED || isOff_(r.status)) &&
        (Date.now() - toMs_(r.receivedAt || r.reviewedAt || r.date)) > ARCHIVE_DAYS * 864e5 && !nurseClaimCounts_(r.id).pending) return false;
    return true;
  }).map(function (r) {
    // الإثراء (الشحنات/المواعيد/حالة الطبيب) يُحسب مرة واحدة لكل طلب في نفس الاستدعاء —
    // الدخول والمزامنة يطلبان عدة قوائم معاً (الطلبات، التنبيهات، الإحصائيات…) على نفس البيانات
    const memo = MEMO_.qr || (MEMO_.qr = {});
    if (memo[r.id]) return memo[r.id];
    memo[r.id] = r;
    const st = shipState_(r, byReq[r.id] || []);
    r.nurseIssueCount = nurseClaimCounts_(r.id).total; r.pendingNurseIssues = nurseClaimCounts_(r.id).pending;
    r.itemCount = st.total;
    r.dispatchedCount = st.dispatched;
    r.partialItems = st.partialItems;
    r.totalQty = st.totalQty;
    r.sentQty = st.sentQty;
    r.remainingQty = st.remainingQty;
    r.remainingItems = st.sentQty > 0 && st.remainingQty > 0 ? st.remaining : [];
    r.shipmentCount = st.ships.length;
    r.lastShipAt = st.ships.length ? st.ships.reduce(function (m, g) { return toMs_(g.sentAt) > toMs_(m) ? g.sentAt : m; }, '') : '';
    r.pendingShipments = st.pending;
    r.firstShipAt = st.ships.length ? st.ships.reduce(function (m, g) { return !m || (toMs_(g.sentAt) && toMs_(g.sentAt) < toMs_(m)) ? g.sentAt : m; }, '') : '';
    // معاينة أول 3 أصناف في البطاقة + عدد التعليقات والبلاغات المفتوحة
    const live = st.items.filter(function (i) { return i.target > 0 && !i.rejected; });
    r.preview = live.slice(0, 3).map(function (i) { return { item: i.item, qty: i.target }; });
    r.previewMore = Math.max(0, live.length - 3);
    const rc = reqCounts_();
    r.comments = rc.comments[r.id] || 0;
    r.openComplaints = rc.open[r.id] || 0;
    Object.assign(r, arrivalOf_(r.id, st.ships));
    r.openIssues = riOpenIndex_()[r.id] || 0;
    // أصناف «جاري البحث عن مورد» (غير متوفرة بمستودعنا): شارة على البطاقة + قالب Excel للطلبيات الخارجية
    r.sourcing = st.items.filter(function (i) { return i.itemStatus === IT_SOURCING_ && i.remainingQty > 0 && !i.rejected; }).map(function (i) { return { item: i.item, qty: i.remainingQty }; });
    r.dupBy = dupIndex_()[r.id] || null; // مكرر محتمل: طلب أحدث لنفس العيادة يغطي أصنافه
    const sb = statusByIndex_()[r.id];
    if (sb && sb._last) r.lastBy = sb._last; // آخر من حدّث الحالة (التموين: أحمد / وائل …)
    // شحنة وصل بوكسها الفرع ولم تُستلم بعد → «وصل الفرع»
    const waiting = st.ships.filter(function (g) { return !g.received && g.delivered; });
    r.atBranch = waiting.length > 0;
    // مكان البوكس وصورته (رابط Drive فقط، لا تُحفظ الصورة في النظام): الممرضة تعرف وين تستلم، والطبيب يشوف وين وصل
    if (r.atBranch) {
      const dl = waiting[waiting.length - 1].delivered;
      r.boxAt = { to: dl.to, photo: dl.photo, at: dl.at, box: dl.box };
    }
    // من يعتمد: حسب مسار الطلب المحفوظ عليه؛ الطلبات القديمة (قبل المسارات): الطبيب فقط — اعتماد مدير الفرع القديم أُلغي
    r.needsReview = r.flowSaved ? (r.flow.approval === 'doctor' ? !!r.doctor && !!reviewers[r.doctor] : r.flow.approval === 'branch' ? r.approver === 'branch' && branchManagers_(r.branch).length > 0 : false)
      : r.approver === 'branch' ? false : !!reviewers[r.doctor];
    if (!r.needsReview && (r.approver === 'branch' || r.flowSaved) && r.status === ST.REVIEW) r.status = ST.NEW;
    r.cleared = !r.needsReview || r.status === ST.APPROVED || !!r.approvedAt;
    r.awaitingDoctor = r.needsReview && !r.cleared && AWAITING_DOCTOR.indexOf(r.status) !== -1;
    if (r.awaitingDoctor && r.status === ST.NEW) r.status = ST.REVIEW; // طلب قديم «جديد» = لدى الطبيب
    r.doctorApproved = r.needsReview && r.cleared;
    r.subs = (byReq[r.id] || []).filter(function (x) { return str_(x.SubstituteOf); }).map(function (x) {
      return { returnId: str_(x.ReturnID), originalBatch: Number(x.OriginalBatch) || 0, item: str_(x.ItemName), of: str_(x.SubstituteOf), qty: Number(x.RequestedQty) || 0, status: str_(x.SubStatus), note: str_(x.SubNote), by: str_(x.SubBy), at: x.SubAt };
    });
    r.pendingSubs = r.subs.filter(function (x) { return x.status === SUB_ST.PENDING; }).length;
    Object.assign(r, deadline_(r));
    // المرحلة الحالية تجاوزت وقتها المستهدف؟ (للبطاقة والمتابعة)
    const cur = slaOf_(r, orderRules_(), Date.now()).filter(function (x) { return !x.done; }).pop();
    r.slaLate = cur && cur.late ? { k: cur.k, hrs: cur.hrs, target: cur.target } : null;
    r._ms = toMs_(r.date);
    return r;
  }).sort(function (a, b) { return b._ms - a._ms; });
}

/** عدد التعليقات والبلاغات المفتوحة لكل طلب (مرة واحدة لكل استدعاء) */
function reqCounts_() {
  if (MEMO_.reqCounts) return MEMO_.reqCounts;
  const o = { comments: {}, open: {} };
  read_('Comments').rows.forEach(function (r) { const id = str_(r.RequestID); if (id) o.comments[id] = (o.comments[id] || 0) + 1; });
  read_('Complaints').rows.forEach(function (r) {
    const id = str_(r.RequestID);
    if (id && !(r.Resolved === true || str_(r.Resolved).toUpperCase() === 'TRUE')) o.open[id] = (o.open[id] || 0) + 1;
  });
  return (MEMO_.reqCounts = o);
}

/* =====================================================================
 *  مواعيد الطلبات: الشهري يُرفع 15–20 ويُستلم قبل نهاية يوم 1 من الشهر التالي؛ الطارئ: الهدف ساعتان والحد الأقصى 48 ساعة
 * ===================================================================== */

/* ---------------------------------------------------------------------
 *  قواعد الطلبات — تُعدَّل من تبويب «قواعد الطلبات» (التموين / المالية / التنفيذية / الجودة) وتُطبَّق فوراً.
 *  تُحفظ في تبويب Settings. الحد 0 = بلا حد. عدد الطلبات لكل من يرفع (حسابه) في الشهر بتوقيت الرياض،
 *  ولا يُحسب الطلب الملغي أو المرفوض ولا الطلبات السابقة بأثر رجعي.
 * --------------------------------------------------------------------- */
const ORDER_RULES_ = [
  // [المفتاح في الواجهة, المفتاح في Settings, الافتراضي, الأدنى, الأعلى, الوصف في الشيت]
  ['winStart', 'MonthlyWindowStart', MONTHLY_WINDOW[0], 1, 31, 'بداية نافذة الطلب الشهري (يوم من الشهر)'],
  ['winEnd', 'MonthlyWindowEnd', MONTHLY_WINDOW[1], 1, 31, 'نهاية نافذة الطلب الشهري (يوم من الشهر)'],
  ['dispatchDay', 'MonthlyDispatchDay', 1, 1, 31, 'يوم صرف الطلب الشهري — بعد نهاية النافذة = نفس الشهر، وإلا الشهر التالي'],
  ['monthlyMax', 'MonthlyMaxPerMonth', 0, 0, 99, 'عدد الطلبات الشهرية المسموحة لكل طبيب في الشهر أياً كانت الممرضة (0 = بلا حد) — حد خاص لطبيب في DoctorLimits'],
  ['monthlyLock', 'MonthlyLockedAfterWindow', 0, 0, 1, 'إقفال الطلب الشهري بعد نهاية النافذة: 1 = مقفل · 0 = مفتوح (يُرفع ويُعلَّم «متأخر»)'],
  ['emergencyMax', 'EmergencyMaxPerMonth', 0, 0, 99, 'عدد الطلبات الطارئة المسموحة لكل طبيب في الشهر أياً كانت الممرضة (0 = بلا حد) — حد خاص لطبيب في DoctorLimits'],
  ['emergencyHours', 'EmergencyDueHours', EMERGENCY_DUE_HOURS, 3, 48, 'مهلة الطلب الطارئ بالساعات (من 3 إلى 48)'],
  ['emergencyMaxItems', 'EmergencyMaxItems', 0, 0, 200, 'أقصى عدد أصناف مختلفة (مستهلك أو ماتيريال) في الطلب الطارئ (0 = بلا حد)'],
  ['freeLocked', 'FreeItemsLocked', 0, 0, 1, 'إقفال إدخال صنف حر (مستهلك أو ماتيريال) للتمريض: 1 = مقفل · 0 = مسموح'],
  ['remindOn', 'MonthlyRemindersOn', 1, 0, 1, 'تذكير الأطباء والممرضات بمهلة الطلب الشهري: 1 = يعمل · 0 = متوقف'],
  ['remindDaysBefore', 'MonthlyRemindDaysBefore', 1, 0, 10, 'تذكير من لم يرفع طلبه الشهري قبل نهاية النافذة بكم يوم (0 = آخر يوم فقط)'],
  ['remindHour', 'MonthlyRemindHour', 9, 0, 23, 'ساعة إرسال التذكير بتوقيت الرياض (0–23)'],
  // الوقت المستهدف لكل مرحلة (ساعات) — مؤشرات الأداء في «متابعة المواعيد» وتنبيه «تجاوز وقت المرحلة» على البطاقة
  ['slaApprM', 'SlaApproveMonthly', 24, 1, 720, 'الشهري: اعتماد الطبيب/مدير الفرع خلال (ساعة) من الرفع'],
  ['slaPrepM', 'SlaPrepMonthly', 48, 1, 720, 'الشهري: بدء التجهيز خلال (ساعة) من الاعتماد'],
  ['slaSendM', 'SlaSendMonthly', 48, 1, 720, 'الشهري: الإرسال للفرع خلال (ساعة) من بدء التجهيز'],
  ['slaArrM', 'SlaArriveMonthly', 24, 1, 720, 'الشهري: الوصول للفرع خلال (ساعة) من الإرسال'],
  ['slaRcvM', 'SlaReceiveMonthly', 24, 1, 720, 'الشهري: استلام الممرضة خلال (ساعة) من الوصول'],
  // الشهري: نافذة «الإرسال للفرع» بتاريخ ووقت (من / إلى) داخل شهر الطلب — مثلاً من 1 فبراير 00:00 إلى 1 فبراير 23:00
  ['sendFromDay', 'MonthlySendFromDay', 1, 1, 31, 'الشهري: بداية الإرسال للفرع (يوم من شهر الطلب)'],
  ['sendFromHour', 'MonthlySendFromHour', 0, 0, 23, 'الشهري: بداية الإرسال للفرع (الساعة)'],
  ['sendToDay', 'MonthlySendToDay', 1, 1, 31, 'الشهري: آخر موعد للإرسال للفرع (يوم من شهر الطلب)'],
  ['sendToHour', 'MonthlySendToHour', 23, 0, 23, 'الشهري: آخر موعد للإرسال للفرع (الساعة)'],
  ['remindBeforePct', 'StageRemindBeforePct', 25, 0, 90, 'تنبيه المسؤول قبل موعد المرحلة: لما يبقى هذا الجزء من وقتها (%) — 0 = بدون تنبيه مسبق'],
  ['slaApprE', 'SlaApproveEmergency', 2, 1, 720, 'الطارئ: اعتماد الطبيب/مدير الفرع خلال (ساعة) من الرفع'],
  ['slaPrepE', 'SlaPrepEmergency', 2, 1, 720, 'الطارئ: بدء التجهيز خلال (ساعة) من الاعتماد'],
  ['slaSendE', 'SlaSendEmergency', 4, 1, 720, 'الطارئ: الإرسال للفرع خلال (ساعة) من بدء التجهيز'],
  ['slaArrE', 'SlaArriveEmergency', 4, 1, 720, 'الطارئ: الوصول للفرع خلال (ساعة) من الإرسال'],
  ['slaRcvE', 'SlaReceiveEmergency', 4, 1, 720, 'الطارئ: استلام الممرضة خلال (ساعة) من الوصول']
];
/*
 * أوقات المراحل (مؤشرات الأداء): لكل طلب، كم استغرقت كل مرحلة مقارنة بالوقت المستهدف لها.
 * الاعتماد: الرفع ← الاعتماد · التجهيز: الاعتماد ← بدء التجهيز · الإرسال: بدء التجهيز ← أول شحنة ·
 * الوصول: أول شحنة ← وصول البوكس للفرع · الاستلام: الوصول (أو الإرسال) ← استلام الممرضة. الساعات متصلة (24 ساعة في اليوم).
 */
const SLA_STAGES_ = ['appr', 'prep', 'send', 'arr', 'rcv'];
/**
 * رفض الاستلام في الشهر: متى (تاريخ ووقت)، من رفض، رقم الطلب، السبب، وما كان مطلوباً (الصنف الأصلي إن كان المرسل بديلاً)
 * — من سطور الشحنات المرفوضة عند الاستلام (RejectReason) وتوقيع الشحنة.
 */
function receiptRejects_(inPeriod) {
  const ids = scopedRequestIds_();
  const ship = {};
  read_('Shipments').rows.forEach(function (r) { ship[str_(r.RequestID) + '#' + Number(r.Batch)] = r; });
  const items = {};
  read_('RequestItems').rows.forEach(function (r) { items[str_(r.RequestID) + '|' + str_(r.ItemName)] = r; });
  const reqs = {};
  requestRows_().forEach(function (r) { reqs[str_(r.RequestID)] = r; });
  return read_('ShipmentItems').rows.filter(function (r) { return str_(r.RejectReason) && (!ids || ids[str_(r.RequestID)]); }).map(function (r) {
    const id = str_(r.RequestID), sh = ship[id + '#' + Number(r.Batch)] || {}, it = items[id + '|' + str_(r.ItemName)] || {}, q = reqs[id] || {};
    const orig = str_(it.SubstituteOf), origRow = orig ? items[id + '|' + orig] || {} : it;
    return { time: sh.ReceivedAt || r.DispatchedAt, by: str_(sh.ReceivedBy) || str_(sh.ReceiverName), receiver: str_(sh.ReceiverName), id: id, batch: Number(r.Batch),
      reason: str_(r.RejectReason), photo: str_(r.RejectPhoto), item: str_(r.ItemName), qty: Number(r.Qty) || 0,
      requested: orig || str_(r.ItemName), requestedQty: Number(origRow.RequestedQty) || 0, substitute: !!orig,
      clinic: str_(q.Clinic), doctor: str_(q.Doctor), nurse: str_(q.Nurse), branch: str_(q.Branch), type: str_(q.Type) };
  }).concat(read_('RequestReturns').rows.filter(function (r) { return str_(r.Kind) === 'reject' && str_(r.Source) !== 'undispatched' && str_(r.Status) === 'received' && reqs[str_(r.RequestID)] && (!ids || ids[str_(r.RequestID)]); }).map(function (r) { const q = reqs[str_(r.RequestID)], old = items[str_(r.RequestID) + '|' + str_(r.ItemName)] || {}; return { time: r.ReceivedAt, by: str_(r.ReceivedBy), receiver: str_(r.CreatedBy), id: str_(r.RequestID), batch: Number(r.Batch) || 0, reason: str_(r.Reason), photo: str_(r.Photo), item: str_(r.ItemName), qty: Number(r.Qty), requested: str_(r.ItemName), requestedQty: Number(old.RequestedQty) || 0, substitute: false, clinic: str_(q.Clinic), doctor: str_(q.Doctor), nurse: str_(q.Nurse), branch: str_(q.Branch), type: str_(q.Type) }; })).filter(function (x) { return !inPeriod || inPeriod(x.time); })
    .sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); });
}
/** الطلبات المحمّلة الآن في بوكسات (لقياس مرحلة الوصول للفرع) */
function boxedRequests_() {
  if (MEMO_.boxedReqs) return MEMO_.boxedReqs;
  const o = {};
  read_('Boxes').rows.forEach(function (b) { boxLoads_(b.Loads).forEach(function (l) { o[l.split('#')[0]] = true; }); });
  return (MEMO_.boxedReqs = o);
}
const SLA_KEY_ = { appr: 'slaAppr', prep: 'slaPrep', send: 'slaSend', arr: 'slaArr', rcv: 'slaRcv' };
/**
 * وقت الوصول المستهدف لكل فرع (بالدقائق) — المسافة من مكان التجهيز تختلف (مثلاً بريدة 10 دقائق، عنيزة 55 دقيقة)
 * Settings ← BranchArrival = {"بريدة": {"m": 120, "e": 45}} · m = الشهري، e = الطارئ · الفارغ = الوقت العام لمرحلة الوصول
 */
const BRANCH_ARR_KEY_ = 'BranchArrival';
function branchArrival_() {
  if (MEMO_.branchArr) return MEMO_.branchArr;
  let o = {};
  try { o = JSON.parse(str_(getSetting_(BRANCH_ARR_KEY_, '')) || '{}') || {}; } catch (e) { o = {}; }
  return (MEMO_.branchArr = o && typeof o === 'object' && !Array.isArray(o) ? o : {});
}
function slaTarget_(R, k, type, branch) {
  const f = type === 'طارئ' ? 'e' : 'm';
  if (k === 'arr' && branch) {
    const b = branchArrival_()[str_(branch)];
    if (b && typeof b[f] === 'number' && b[f] > 0) return Math.round(b[f] / 60 * 100) / 100;
  }
  return R[SLA_KEY_[k] + (type === 'طارئ' ? 'E' : 'M')];
}
/** نافذة الإرسال للفرع للطلب الشهري: { from, to } بالمللي ثانية داخل شهر الطلب */
function sendWindow_(r, R) {
  const m = r.orderMonth || orderMonthOf_(r.type, r.submittedAt || r.date); if (!m) return null;
  const y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)), last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const at = function (d, h, end) { d = Math.min(d, last); return new Date(m + '-' + ('0' + d).slice(-2) + 'T' + ('0' + h).slice(-2) + (end ? ':59:59' : ':00:00') + '+03:00').getTime(); };
  const from = at(R.sendFromDay, R.sendFromHour), to = at(R.sendToDay, R.sendToHour, true);
  return to > from ? { from: from, to: to } : { from: from, to: from + 864e5 - 1 };
}
function slaOf_(r, R, now) {
  const H = 36e5, sub = r.submittedAt || r.date, ms = toMs_;
  const ship = r.firstShipAt || r.sentAt;
  // طلب تجاوز المرحلة بدون ختم وقتها (بيانات قديمة): نهايتها = أول ختم لمرحلة بعدها
  const after = r.prepAt || ship || r.arrivedAt || r.receivedAt;
  const cleared = !r.needsReview ? sub : r.cleared ? (r.approvedAt || r.reviewedAt || after) : after || '';
  const live = !isOff_(r.status) && r.status !== ST.RECEIVED;
  const st = [];
  const add = function (k, a, b, dueAbs) {
    if (!ms(a)) return;
    if (!ms(b) && !live) return; // طلب منتهٍ بلا ختم لهذه المرحلة: لا يُحسب
    const end = ms(b) || now, h = Math.max(0, (end - ms(a)) / H);
    // موعد ثابت (نافذة الإرسال الشهري) أو ساعات من بداية المرحلة
    const due = dueAbs || ms(a) + slaTarget_(R, k, r.type, r.branch) * H, target = dueAbs ? round1_(Math.max(0, (dueAbs - ms(a)) / H)) : slaTarget_(R, k, r.type, r.branch);
    st.push({ k: k, hrs: round1_(h), target: target, done: !!ms(b), late: end > due, start: ms(a), end: ms(b) || 0, due: due });
  };
  const win = isEmergencyType_(r.type) ? null : sendWindow_(r, R);
  if (r.needsReview) add('appr', sub, cleared || (r.status === ST.REJECTED ? r.reviewedAt : ''));
  if (cleared && r.status !== ST.REJECTED) {
    add('prep', cleared, r.prepAt || ship || r.arrivedAt || r.receivedAt);
    if (r.prepAt || ship) add('send', r.prepAt || cleared, ship, win ? win.to : 0); // الشهري: آخر موعد في نافذة الإرسال
    // الوصول للفرع يُقاس فقط لما تمشي الشحنة في بوكس (وصل، أو محمّلة الآن)؛ غير ذلك من الإرسال للاستلام مباشرة
    const boxed = r.arrivedAt || (!r.receivedAt && boxedRequests_()[r.id]);
    if (ship && boxed) add('arr', ship, r.arrivedAt);
    if (ship && (r.arrivedAt || !boxed)) add('rcv', r.arrivedAt || ship, r.receivedAt);
  }
  return st;
}
function orderRules_() {
  if (MEMO_.orderRules) return MEMO_.orderRules;
  const o = {};
  ORDER_RULES_.forEach(function (d) {
    const n = Math.floor(num_(getSetting_(d[1], d[2])));
    o[d[0]] = n >= d[3] && n <= d[4] ? n : d[2];
  });
  if (o.winEnd < o.winStart) { o.winStart = MONTHLY_WINDOW[0]; o.winEnd = MONTHLY_WINDOW[1]; }
  return (MEMO_.orderRules = o);
}
/** نهاية يوم الصرف للطلب الشهري المرفوع في subMs: يوم الصرف بعد نهاية النافذة = نفس الشهر، وإلا الشهر التالي */
function monthlyDue_(subMs, R) {
  const ymd = riyadh_(subMs);
  let y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7));
  const step = function () { m++; if (m > 12) { m = 1; y++; } };
  const at = function () {
    const d = Math.min(R.dispatchDay, new Date(Date.UTC(y, m, 0)).getUTCDate());
    return new Date(y + '-' + ('0' + m).slice(-2) + '-' + ('0' + d).slice(-2) + 'T00:00:00+03:00').getTime() + 864e5 - 1;
  };
  if (R.dispatchDay <= R.winEnd) step();
  let due = at();
  if (due < subMs) { step(); due = at(); }
  return due;
}
/**
 * «شهر الطلب» للإحصائيات والمالية: الطلب الشهري يُرفع مسبقاً في النافذة (مثلاً 15–20 يناير) وهو طلب شهر الصرف (فبراير)،
 * فيُحسب في شهر صرفه. الطارئ مفتوح ويُحسب في شهر رفعه. ←  'YYYY-MM'
 */
function orderMonthOf_(type, subAt) {
  const ms = toMs_(subAt); if (!ms) return '';
  const ymd = riyadh_(ms);
  if (isEmergencyType_(type)) return ymd.slice(0, 7);
  // من يوم بداية النافذة فما بعد = طلب الشهر التالي · قبله = طلب نفس الشهر (متأخر)
  let y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7));
  if (Number(ymd.slice(8, 10)) >= orderRules_().winStart) { m++; if (m > 12) { m = 1; y++; } }
  return y + '-' + ('0' + m).slice(-2);
}
/** طلب شهري مرفوع برا نافذة الطلب (مثلاً قبل 15 أو بعد 20) = «شهري متأخر» — الأثر الرجعي والطارئ لا يُعلَّمان */
function lateMonthly_(r) {
  if (isEmergencyType_(r.Type) || isBackdated_(r)) return false;
  const ms = toMs_(r.SubmittedAt || r.Date); if (!ms) return false;
  const d = Number(riyadh_(ms).slice(8, 10)), R = orderRules_();
  return d < R.winStart || d > R.winEnd;
}
/** لحظة الطلب في فلتر الفترة: الشهري = أول يوم من شهر الطلب، الطارئ = وقت رفعه */
function periodMs_(r) {
  const sub = r.submittedAt || r.date;
  if (isEmergencyType_(r.type)) return toMs_(sub);
  const m = r.orderMonth || orderMonthOf_(r.type, sub);
  return m ? new Date(m + '-01T00:00:00+03:00').getTime() : toMs_(sub);
}
/** طلبات هذا الشهر لمن يرفع (حسب النوع) */
/**
 * الحد الشهري/الطارئ للطبيب نفسه (أو للعيادة في طلب مستهلكات العيادة) أياً كانت الممرضة التي تطلب له.
 * الملغي والمرفوض والأثر الرجعي لا يُحسب. يرجع { الطبيب أو العيادة: { monthly, emergency } }
 */
function orderTarget_(doctor, clinic) { return str_(doctor) || str_(clinic); }
/** طارئ؟ (يشمل صيغاً قديمة/مستوردة مثل «Emergency» أو «طارئ (عاجل)») — كل ما عداه شهري */
function isEmergencyType_(v) { return /طار|emerg|urgent/i.test(str_(v)); }
function orderUsage_() {
  const month = riyadh_(Date.now()).slice(0, 7), out = {};
  read_('Requests').rows.forEach(function (r) {
    if (!str_(r.RequestID) || isOff_(str_(r.Status)) || isBackdated_(r) || isYes_(r.Exempt)) return; // الطارئ «مستهلك مستثنى» لا يُحسب
    if (monthOf_(r.SubmittedAt || r.Date) !== month) return;
    const k = orderTarget_(r.Doctor, r.Clinic), br = reqBranch_(r);
    // لكل طبيب: المجموع + لكل فرع («الطبيب|الفرع») — الحد يُطبَّق على كل فرع على حدة (للطبيب بوكس في كل فرع)
    [k, k + '|' + br].forEach(function (key) {
      const u = out[key] || (out[key] = { monthly: 0, emergency: 0, ids: { m: [], e: [] } });
      // أرقام الطلبات المحسوبة — تظهر في «قواعد الطلبات» للتحقق من العدد
      if (isEmergencyType_(r.Type)) { u.emergency++; u.ids.e.push(str_(r.RequestID)); } else { u.monthly++; u.ids.m.push(str_(r.RequestID)); }
    });
  });
  return out;
}
/**
 * حد خاص لطبيب (زيادة أو تقليل عن الحد العام) — Settings ← DoctorLimits = {"د. خالد": {"m": 2, "e": 1, "i": 15}}
 * m = الطلبات الشهرية، e = الطلبات الطارئة، i = أقصى عدد أصناف في الطلب الطارئ
 * الفارغ = الحد العام · 0 = بلا حد (مثل الحد العام)
 */
const DOC_LIMITS_KEY_ = 'DoctorLimits';
function docLimits_() {
  if (MEMO_.docLimits) return MEMO_.docLimits;
  let o = {};
  try { o = JSON.parse(str_(getSetting_(DOC_LIMITS_KEY_, '')) || '{}') || {}; } catch (e) { o = {}; }
  return (MEMO_.docLimits = o && typeof o === 'object' && !Array.isArray(o) ? o : {});
}
function limitsFor_(R, target) {
  const o = docLimits_()[str_(target)] || {};
  const pick = function (v, def) { return typeof v === 'number' && v >= 0 ? v : def; };
  return { monthlyMax: pick(o.m, R.monthlyMax), emergencyMax: pick(o.e, R.emergencyMax), emergencyMaxItems: pick(o.i, R.emergencyMaxItems) };
}
function leftOf_(L, u) {
  u = u || { monthly: 0, emergency: 0 };
  return { monthly: L.monthlyMax ? Math.max(0, L.monthlyMax - u.monthly) : null, emergency: L.emergencyMax ? Math.max(0, L.emergencyMax - u.emergency) : null };
}
/** القواعد + حالة النافذة الآن + المستخدَم والمتبقي لمن يرفع الطلبات (الممرضة / المعمل) */
function getOrderRules_(user, target, branch) {
  const R = orderRules_(), now = Date.now();
  const day = Number(riyadh_(now).slice(8, 10));
  const out = Object.assign({}, R, {
    today: day, inWindow: day >= R.winStart && day <= R.winEnd,
    dispatchAt: new Date(monthlyDue_(now, R) - 864e5 + 1),
    canEdit: !!user && allowed_(API_.saveOrderRules, user)
  });
  if (user && (user.screen === 'nurse' || user.screen === 'lab')) {
    // لكل طبيب/عيادة: الواجهة تعرض المتبقي للطبيب المختار في الطلب
    const u = orderUsage_();
    out.usedBy = u;
    if (target !== undefined && target !== null) {
      const key = str_(target) + (branch !== undefined && branch !== null ? '|' + str_(branch) : '');
      out.used = u[key] || { monthly: 0, emergency: 0 }; out.left = leftOf_(limitsFor_(R, target), out.used);
    }
  }
  out.docLimits = docLimits_();
  out.branchArr = branchArrival_();
  if (out.canEdit) {
    out.branches = getBranches_();
    // شاشة القواعد: الحدود الخاصة مع استهلاك هذا الشهر، وأسماء الأطباء والعيادات للاختيار
    out.usedBy = out.usedBy || orderUsage_();
    const names = {};
    read_('Doctors').rows.forEach(function (d) { if (str_(d.DoctorName)) names[str_(d.DoctorName)] = 1; });
    out.targets = Object.keys(names).sort();
  }
  return out;
}
function saveOrderRules_(user, v) {
  v = v || {};
  const vals = {};
  const cur = orderRules_();
  ORDER_RULES_.forEach(function (d) {
    const n = v[d[0]] === undefined ? cur[d[0]] : Number(v[d[0]]); // حقل لم يُرسل يبقى كما هو
    if (!(Math.floor(n) === n && n >= d[3] && n <= d[4])) throw new Error('ERR_RULE_RANGE:' + d[0]);
    vals[d[0]] = n;
  });
  if (vals.winEnd < vals.winStart) throw new Error('ERR_RULE_WINDOW');
  // الحدود الخاصة لكل طبيب: الفارغ = الحد العام، 0–99 (0 = بلا حد)
  let dl = null;
  if (v.docLimits !== undefined) {
    if (!v.docLimits || typeof v.docLimits !== 'object' || Array.isArray(v.docLimits)) throw new Error('ERR_RULE_RANGE:docLimits');
    dl = {};
    Object.keys(v.docLimits).slice(0, 300).forEach(function (k) {
      const name = clean_(k, 80), x = v.docLimits[k] || {}, o = {};
      ['m', 'e', 'i'].forEach(function (f) {
        if (x[f] === '' || x[f] === null || x[f] === undefined) return;
        const n = Number(x[f]);
        if (!(Math.floor(n) === n && n >= 0 && n <= (f === 'i' ? 200 : 99))) throw new Error('ERR_RULE_RANGE:docLimits');
        o[f] = n;
      });
      if (name && Object.keys(o).length) dl[name] = o;
    });
  }
  // وقت الوصول لكل فرع بالدقائق: الفارغ = الوقت العام، من 5 دقائق إلى 30 يوماً
  let ba = null;
  if (v.branchArr !== undefined) {
    if (!v.branchArr || typeof v.branchArr !== 'object' || Array.isArray(v.branchArr)) throw new Error('ERR_RULE_RANGE:branchArr');
    ba = {};
    Object.keys(v.branchArr).slice(0, 50).forEach(function (k) {
      const name = clean_(k, 60), x = v.branchArr[k] || {}, o = {};
      ['m', 'e'].forEach(function (f) {
        if (x[f] === '' || x[f] === null || x[f] === undefined) return;
        const n = Number(x[f]);
        if (!(Math.floor(n) === n && n >= 5 && n <= 43200)) throw new Error('ERR_RULE_RANGE:branchArr');
        o[f] = n;
      });
      if (name && Object.keys(o).length) ba[name] = o;
    });
  }
  withLock_(function () {
    const t = freshTable_('Settings');
    const changes = [];
    if (ba) {
      const js = JSON.stringify(ba), row = t.rows.filter(function (r) { return str_(r.Key) === BRANCH_ARR_KEY_; })[0];
      if (!row) { append_('Settings', { Key: BRANCH_ARR_KEY_, Value: js, Notes: 'وقت الوصول المستهدف لكل فرع بالدقائق: m = الشهري، e = الطارئ (الفارغ = الوقت العام)' }); changes.push(BRANCH_ARR_KEY_ + '=' + js); }
      else if (str_(row.Value) !== js) { setCells_(t, row, { Value: js }); changes.push(BRANCH_ARR_KEY_ + '=' + js); }
    }
    ORDER_RULES_.forEach(function (d) {
      const row = t.rows.filter(function (r) { return str_(r.Key) === d[1]; })[0];
      if (!row) { append_('Settings', { Key: d[1], Value: vals[d[0]], Notes: d[5] }); changes.push(d[1] + '=' + vals[d[0]]); }
      else if (str_(row.Value) !== String(vals[d[0]])) { setCells_(t, row, { Value: vals[d[0]] }); changes.push(d[1] + '=' + vals[d[0]]); }
    });
    if (dl) {
      const js = JSON.stringify(dl), row = t.rows.filter(function (r) { return str_(r.Key) === DOC_LIMITS_KEY_; })[0];
      if (!row) { append_('Settings', { Key: DOC_LIMITS_KEY_, Value: js, Notes: 'حد خاص لكل طبيب: m = الشهري، e = الطارئ، i = أصناف الطارئ (الفارغ = الحد العام، 0 = بلا حد)' }); changes.push(DOC_LIMITS_KEY_ + '=' + js); }
      else if (str_(row.Value) !== js) { setCells_(t, row, { Value: js }); changes.push(DOC_LIMITS_KEY_ + '=' + js); }
    }
    if (changes.length) logAction_('', 'تعديل قواعد الطلبات: ' + changes.join('، '), user.name);
  });
  resetMemo_();
  return getOrderRules_(user);
}
/** فحص قواعد الطلب قبل الحفظ: عدد الطارئ / الشهري في الشهر، وعدد أصناف الطارئ */
function checkOrderRules_(user, type, itemCount, target, branch) {
  const R0 = orderRules_(), u = orderUsage_()[str_(target) + (branch !== undefined ? '|' + str_(branch) : '')] || { monthly: 0, emergency: 0 };
  const R = Object.assign({}, R0, limitsFor_(R0, target));
  const emLeft = R.emergencyMax ? Math.max(0, R.emergencyMax - u.emergency) : '';
  if (type === 'طارئ') {
    if (R.emergencyMaxItems && itemCount > R.emergencyMaxItems) throw new Error('ERR_EMERGENCY_ITEMS:max=' + R.emergencyMaxItems + ';n=' + itemCount + ';left=' + emLeft);
    if (R.emergencyMax && u.emergency >= R.emergencyMax) throw new Error('ERR_EMERGENCY_LIMIT:max=' + R.emergencyMax);
  } else {
    // بعد نهاية النافذة: إن أقفله التموين/المالية/الأدمن يُرفض الشهري (الطارئ والأثر الرجعي مستثنيان)
    if (R.monthlyLock && Number(riyadh_(Date.now()).slice(8, 10)) > R.winEnd) throw new Error('ERR_MONTHLY_CLOSED:a=' + R.winStart + ';b=' + R.winEnd);
    if (R.monthlyMax && u.monthly >= R.monthlyMax) throw new Error('ERR_MONTHLY_LIMIT:max=' + R.monthlyMax);
  }
}

/** بداية يوم 1 من الشهر التالي لـ 'yyyy-MM' بتوقيت الرياض */
function nextMonthStart_(ym) {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  return new Date(ny + '-' + ('0' + nm).slice(-2) + '-01T00:00:00+03:00');
}

/** موعد الاستلام المستحق وحالة التأخير لطلب (بعد mapRequest_) */
function deadline_(r, nowMs) {
  const now = nowMs || Date.now();
  const sub = toMs_(r.submittedAt || r.date);
  if (!sub || r.backdated) return { dueAt: '', overdue: false, atRisk: false, lateSubmit: false };
  // الرفع بعد يوم 20 مسموح عادي، لكنه يُعلَّم «رُفع متأخراً» (قبل 15 = مبكر، لا مشكلة)
  let due, lateSubmit = false;
  const R = orderRules_();
  if (r.type === 'طارئ') due = sub + R.emergencyHours * 36e5;
  else {
    const ymd = riyadh_(sub);
    const day = Number(ymd.slice(8, 10));
    lateSubmit = day > R.winEnd;
    due = monthlyDue_(sub, R);
  }
  const done = r.status === ST.RECEIVED || isOff_(r.status);
  const recv = toMs_(r.receivedAt);
  const overdue = !done && now > due;
  // قريب من الموعد: لم يُرسل منه شيء بعد والمتبقي أقل من 5 أيام (أو نصف مهلة الطارئ)
  const window = r.type === 'طارئ' ? R.emergencyHours * 36e5 / 2 : AT_RISK_DAYS * 864e5;
  const atRisk = !done && !overdue && due - now < window && !(r.sentQty > 0) && !toMs_(r.sentAt);
  return { dueAt: new Date(due), overdue: overdue, atRisk: atRisk, lateSubmit: lateSubmit,
    lateReceipt: r.status === ST.RECEIVED && recv > due };
}

/** أين يقف الطلب الآن ومن المسؤول عنه */
/* =====================================================================
 *  تأخر المراحل حسب «قواعد الطلبات»: من المسؤول عن كل مرحلة، تنبيه تلقائي له، وتقرير التأخيرات
 *  الاعتماد ← الطبيب (أو مدير الفرع) · التجهيز والإرسال ← التموين · الوصول ← السواق (يتابعه التموين) · الاستلام ← الممرضة
 * ===================================================================== */
const STAGE_ROLE_ = { appr: 'doctor', prep: 'procurement', send: 'procurement', arr: 'driver', rcv: 'nurse' };
const SLA_STAGE_AR_ = { appr: 'الاعتماد', prep: 'بدء التجهيز', send: 'الإرسال للفرع', arr: 'الوصول للفرع', rcv: 'استلام الممرضة' };
const SLA_ROLE_AR_ = { doctor: 'الطبيب', branch: 'مدير الفرع', procurement: 'التموين', driver: 'السواق', nurse: 'الممرضة' };
/** المسؤول عن مرحلة في طلب: الدور + الاسم إن عُرف */
function stageOwner_(r, k) {
  const role = k === 'appr' && r.approver === 'branch' ? 'branch' : STAGE_ROLE_[k];
  let who = '';
  if (k === 'appr') who = role === 'branch' ? branchManagers_(r.branch).join('، ') : r.doctor;
  else if (k === 'prep') { const sb = statusByIndex_()[r.id] || {}; who = (sb[ST.PREP] || sb[ST.VENDOR_WAIT] || sb[ST.SENT] || {}).by || ''; }
  else if (k === 'send') { const si = (shipItemsIndex_()[r.id] || []).slice().sort(function (a, b) { return Number(a.Batch) - Number(b.Batch); })[0]; who = si ? str_(si.DispatchedBy) : ''; }
  else if (k === 'arr') { let d = null; const dl = deliveriesIndex_(); Object.keys(dl).forEach(function (key) { if (key.split('#')[0] === r.id && (!d || toMs_(dl[key].at) < toMs_(d.at))) d = dl[key]; }); who = r.pickedBy || (d ? d.by : ''); }
  else if (k === 'rcv') who = r.nurse;
  return { role: role, roleAr: SLA_ROLE_AR_[role], who: who };
}
/** المرحلة الجارية الآن للطلب ومن المسؤول وموعدها (لعدّاد البطاقة): { k, due, late, role, who } */
function stageNow_(r, R, now) {
  if (isOff_(r.status) || r.status === ST.RECEIVED || r.backdated) return null;
  const x = slaOf_(r, R, now).filter(function (s2) { return !s2.done; })[0];
  if (!x) return null;
  const o = stageOwner_(r, x.k);
  return { k: x.k, due: x.due, late: x.late, start: x.start, role: o.role, who: o.who };
}
/** تنبيه تلقائي لصاحب المرحلة المتأخرة الآن (مرة واحدة لكل طلب ومرحلة) — من cronTick_ */
function stageLateAlerts_(now) {
  now = now || Date.now();
  const R = orderRules_();
  const live = queryRequests_({}).filter(function (r) { return !isOff_(r.status) && r.status !== ST.RECEIVED && !r.backdated; });
  const sent = {};
  read_('StageAlerts').rows.forEach(function (a) { sent[str_(a.RequestID) + '|' + str_(a.Stage)] = true; });
  const due = [], soon = [];
  live.forEach(function (r) {
    slaOf_(r, R, now).forEach(function (x) {
      if (!x.done && x.late && !sent[r.id + '|' + x.k]) due.push({ r: r, x: x });
      // قبل الموعد: لما يبقى ‎remindBeforePct‎ % من وقت المرحلة (مرة واحدة)
      else if (!x.done && !x.late && R.remindBeforePct && !sent[r.id + '|' + x.k + ':soon'] && x.due - now <= (x.due - x.start) * R.remindBeforePct / 100) soon.push({ r: r, x: x });
    });
  });
  if (soon.length) stageSoonAlerts_(soon.slice(0, 60), now);
  if (!due.length) return 0;
  const batch = due.slice(0, 60); // حد في كل دورة حتى لا تتكدس الرسائل
  withLock_(function () {
    tableWithCols_('StageAlerts');
    batch.forEach(function (d) { append_('StageAlerts', { Timestamp: new Date(now), RequestID: d.r.id, Stage: d.x.k, Owner: stageOwner_(d.r, d.x.k).role, Hours: d.x.hrs, Target: d.x.target }); });
  });
  const docs = doctorAccounts_();
  batch.forEach(function (d) {
    const r = d.r, k = d.x.k, o = stageOwner_(r, k);
    const subject = 'تأخر مرحلة «' + SLA_STAGE_AR_[k] + '» في الطلب ' + r.id + ' (' + d.x.hrs + ' ساعة من ' + d.x.target + ') · Stage overdue';
    const body = mailMsg_({ order: ['ar', 'en'], id: r.id, req: r,
      ar: { title: 'مرحلة «' + SLA_STAGE_AR_[k] + '» تجاوزت وقتها', lead: 'مضى ' + d.x.hrs + ' ساعة والوقت المحدد في قواعد الطلبات ' + d.x.target + ' ساعة (' + (r.type || '') + ').',
        action: 'المسؤول عن هذه المرحلة: ' + o.roleAr + (o.who ? ' (' + o.who + ')' : '') + '. أنجزها الآن أو اكتب سبب التأخير في الطلب.', btn: 'افتح الطلب', foot: 'تنبيه آلي من «قواعد الطلبات».' },
      en: { title: 'The «' + k + '» stage is overdue', lead: d.x.hrs + ' hours passed; the target is ' + d.x.target + ' hours.', btn: 'Open request', foot: 'Automatic alert from the request rules.' } });
    nk_('stage_late');
    if (o.role === 'doctor') { if (docs[r.doctor]) notifyUser_(docs[r.doctor], subject, body); }
    else if (o.role === 'branch') notifyNames_(branchManagers_(r.branch), subject, body);
    else if (o.role === 'nurse') { if (r.nurse) notifyUser_(r.nurse, subject, body); }
    else notifyProcurement_(r.department, subject, body); // التجهيز والإرسال، والوصول (التموين يتابع السواق)
    logAction_(r.id, 'تنبيه تأخر مرحلة «' + SLA_STAGE_AR_[k] + '» (' + d.x.hrs + '/' + d.x.target + ' ساعة) ← ' + o.roleAr, 'النظام');
  });
  return batch.length;
}
/** «باقي كذا ساعة على موعد المرحلة» لصاحبها — مرة واحدة لكل طلب ومرحلة */
function stageSoonAlerts_(list, now) {
  withLock_(function () {
    tableWithCols_('StageAlerts');
    list.forEach(function (d) { append_('StageAlerts', { Timestamp: new Date(now), RequestID: d.r.id, Stage: d.x.k + ':soon', Owner: stageOwner_(d.r, d.x.k).role, Hours: d.x.hrs, Target: d.x.target }); });
  });
  const docs = doctorAccounts_();
  list.forEach(function (d) {
    const r = d.r, k = d.x.k, o = stageOwner_(r, k), left = Math.max(0, (d.x.due - now) / 36e5);
    const leftTxt = left < 1 ? Math.max(1, Math.round(left * 60)) + ' دقيقة' : round1_(left) + ' ساعة';
    const dueTxt = Utilities.formatDate(new Date(d.x.due), TZ, 'yyyy-MM-dd HH:mm');
    const subject = '⏳ باقي ' + leftTxt + ' على موعد «' + SLA_STAGE_AR_[k] + '» — ' + r.id;
    const body = 'الطلب ' + r.id + ' (' + (r.type || '') + ' · ' + (r.clinic || '') + ' · ' + (r.branch || '') + ')\nالمرحلة: ' + SLA_STAGE_AR_[k] + ' — المسؤول: ' + o.roleAr + (o.who ? ' (' + o.who + ')' : '') +
      '\nالموعد المستهدف: ' + dueTxt + ' — باقي ' + leftTxt + '.\nأنجزها قبل الموعد حتى لا تُسجَّل متأخرة.';
    nk_('stage_late');
    if (o.role === 'doctor') { if (docs[r.doctor]) notifyUser_(docs[r.doctor], subject, body); }
    else if (o.role === 'branch') notifyNames_(branchManagers_(r.branch), subject, body);
    else if (o.role === 'nurse') { if (r.nurse) notifyUser_(r.nurse, subject, body); }
    else if (o.role === 'driver' && o.who) notifyUser_(o.who, subject, body);
    else notifyProcurement_(r.department, subject, body);
  });
}
/** عدد المراحل المتأخرة الآن التي يملكها المستخدم (للجرس) */
function myLateStages_(user) {
  const R = orderRules_(), now = Date.now();
  const role = user.screen === 'procurement' || user.screen === 'admin' ? 'procurement' : user.screen;
  let list;
  if (user.screen === 'nurse') list = queryRequests_({ nurse: user.name });
  else if (user.screen === 'doctor') list = queryRequests_({ doctorUser: user });
  else list = queryRequests_({});
  let n = 0;
  list.forEach(function (r) {
    if (isOff_(r.status) || r.status === ST.RECEIVED || r.backdated) return;
    slaOf_(r, R, now).forEach(function (x) {
      if (x.done || !x.late) return;
      const o = stageOwner_(r, x.k).role;
      if (o === role || (role === 'procurement' && o === 'driver') || (user.screen === 'branch' && o === 'branch' && (!user.branch || r.branch === user.branch))) n++;
    });
  });
  return n;
}
/**
 * تقرير التأخيرات: لطلبات الفترة (حسب تاريخ الرفع) ونوعها وفرعها — كل مرحلة تجاوزت وقتها في «قواعد الطلبات»،
 * بكم ساعة، ومن المسؤول (الدور والاسم). measured = عدد المراحل المقاسة لكل مرحلة (لنسبة الالتزام).
 */
function getDelayReport_(user, p) {
  p = p || {};
  const from = parseDay_(p.from), to = parseDay_(p.to, true);
  if (from && to && from > to) throw new Error('ERR_BAD_RANGE');
  const type = p.type === 'طارئ' || p.type === 'شهري' ? p.type : '';
  const f = { branch: str_(p.branch), doctor: str_(p.doctor), clinic: str_(p.clinic), nurse: str_(p.nurse), who: str_(p.who) };
  const R = orderRules_(), now = Date.now();
  const measured = {}, rows = [], reqs = [], opts = { doctors: {}, clinics: {}, nurses: {}, who: {} };
  SLA_STAGES_.forEach(function (k) { measured[k] = 0; });
  const rc = reqCounts_(), iss = riOpenIndex_();
  const allIss = {}, rets = {}, rejs = {};
  read_('ReceiptIssues').rows.forEach(function (r) { const k = str_(r.RequestID); if (k) allIss[k] = (allIss[k] || 0) + 1; });
  read_('RequestReturns').rows.forEach(function (r) { const k = str_(r.RequestID); if (k && /^(pending|received)$/.test(str_(r.Status))) rets[k] = (rets[k] || 0) + 1; });
  read_('ShipmentItems').rows.forEach(function (r) { const k = str_(r.RequestID); if (k && str_(r.RejectReason)) rejs[k] = (rejs[k] || 0) + 1; });
  queryRequests_({}).forEach(function (r) {
    if (isOff_(r.status) || r.backdated || (type && r.type !== type) || (f.branch && r.branch !== f.branch)) return;
    const ms = toMs_(r.submittedAt || r.date);
    if ((from && ms < from.getTime()) || (to && ms > to.getTime())) return;
    if (r.doctor) opts.doctors[r.doctor] = 1; if (r.clinic) opts.clinics[r.clinic] = 1; if (r.nurse) opts.nurses[r.nurse] = 1;
    if ((f.doctor && r.doctor !== f.doctor) || (f.clinic && r.clinic !== f.clinic) || (f.nurse && r.nurse !== f.nurse)) return;
    const st = slaOf_(r, R, now), late = [];
    st.forEach(function (x) {
      measured[x.k] = (measured[x.k] || 0) + 1;
      if (!x.late || round1_(x.hrs - x.target) < 0.1) return; // تأخير بالثواني لا يُعد
      const o = stageOwner_(r, x.k);
      if (o.who) opts.who[o.who] = 1;
      if (f.who && o.who !== f.who) return;
      // الموعد المفترض = بداية المرحلة (انتهاء ما قبلها) + وقتها في «قواعد الطلبات»
      const line = { id: r.id, type: r.type, branch: r.branch, clinic: r.clinic, doctor: r.doctor, nurse: r.nurse, submittedAt: r.submittedAt || r.date,
        stage: x.k, stageAr: SLA_STAGE_AR_[x.k], hrs: x.hrs, target: x.target, over: round1_(x.hrs - x.target), live: !x.done, role: o.role, roleAr: o.roleAr, who: o.who,
        start: x.start ? new Date(x.start) : '', due: x.start ? new Date(x.start + x.target * 36e5) : '', end: x.end ? new Date(x.end) : '' };
      rows.push(line); late.push(line);
    });
    if (!late.length) return;
    // أثر التأخير على الطلب كاملاً: المدة من الرفع حتى الاستلام (أو الآن) مقابل مجموع أوقات مراحله
    const endMs = toMs_(r.receivedAt) || now, total = round1_((endMs - ms) / 36e5);
    const tgt = round1_(st.reduce(function (a, x) { return a + x.target; }, 0));
    reqs.push({ id: r.id, type: r.type, status: r.status, branch: r.branch, clinic: r.clinic, doctor: r.doctor, nurse: r.nurse, submittedAt: r.submittedAt || r.date,
      receivedAt: r.receivedAt || '', open: !r.receivedAt, totalHrs: total, totalTarget: tgt, totalOver: round1_(late.reduce(function (a, x) { return a + x.over; }, 0)),
      lateStages: late.length, comments: rc.comments[r.id] || 0, complaints: rc.open[r.id] || 0, issues: allIss[r.id] || 0, openIssues: iss[r.id] || 0, returns: rets[r.id] || 0, rejects: rejs[r.id] || 0 });
  });
  rows.sort(function (a, b) { return toMs_(a.submittedAt) - toMs_(b.submittedAt) || SLA_STAGES_.indexOf(a.stage) - SLA_STAGES_.indexOf(b.stage); });
  reqs.sort(function (a, b) { return toMs_(a.submittedAt) - toMs_(b.submittedAt); });
  const keys = function (o) { return Object.keys(o).sort(function (a, b) { return a.localeCompare(b); }); };
  return { from: p.from || '', to: p.to || '', type: type, filters: f, requests: queryCount_(reqs, rows), measured: measured, rows: rows, reqs: reqs,
    options: { doctors: keys(opts.doctors), clinics: keys(opts.clinics), nurses: keys(opts.nurses), who: keys(opts.who) },
    rules: SLA_STAGES_.map(function (k) { return { stage: k, stageAr: SLA_STAGE_AR_[k], role: STAGE_ROLE_[k], roleAr: SLA_ROLE_AR_[STAGE_ROLE_[k]], monthly: R[SLA_KEY_[k] + 'M'], emergency: R[SLA_KEY_[k] + 'E'] }; }) };
}
function queryCount_(reqs) { return reqs.length; }
/** ملاحظات الطلب للمراجعة (الجودة / الأدمن / التقارير): التعليقات والبلاغات ومشاكل الاستلام والمرتجعات والرفض والتراجعات */
function getRequestNotes_(user, requestId) {
  const req = mapRequest_(findRequest_(requestId).row);
  const reqMap = {}; reqMap[req.id] = req;
  return {
    id: req.id, comments: comments_(req.id),
    complaints: read_('Complaints').rows.filter(function (r) { return str_(r.RequestID) === req.id; }).map(function (r) {
      return { time: r.Timestamp, author: str_(r.Author), type: str_(r.Type), message: str_(r.Message), resolved: r.Resolved === true || str_(r.Resolved).toUpperCase() === 'TRUE', reply: str_(r.ProcReply), note: str_(r.ResolveNote) }; }),
    issues: read_('ReceiptIssues').rows.filter(function (r) { return str_(r.RequestID) === req.id; }).map(function (r) { return mapRcptIssue_(r, reqMap); }),
    returns: getRequestReturns_(user, req.id),
    rejects: receiptRejects_().filter(function (x) { return x.id === req.id; }),
    reversals: read_('Reversals').rows.filter(function (r) { return str_(r.RequestID) === req.id; }).map(function (r) { return { time: r.Timestamp, user: str_(r.User), scope: str_(r.Scope), from: str_(r.From), to: str_(r.To), reason: str_(r.Reason) }; })
  };
}
/* =====================================================================
 *  الحوكمة والمراقبة (صلاحية governance — الجودة والأدمن): كل ما يحتاج متابعة في مكان واحد
 *  مراحل متأخرة الآن · أصناف لم تُرسل · ملاحظات داخل الطلبات (شكوى / عدم رضا / نقص / زيادة / استرجاع / رفض / تالف)
 *  · البلاغات المفتوحة · مشاكل الاستلام · المرتجعات · الرفض عند الاستلام · أصناف رفضها التموين
 * ===================================================================== */
const GOV_FLAGS_ = [
  ['complaint', /شكو|شكوى|اشتكي|بلاغ/],
  ['unhappy', /غير\s*راض|عدم\s*رض|مو\s*راض|مستاء|زعلان|سيئ|ردي[ءئ]|غير\s*مقبول|متأخر\s*جدا/],
  ['short', /نقص|ناقص|ما\s*وصل|لم\s*يصل|ماوصل|ما\s*جا|ناقصة/],
  ['excess', /زياد|زايد|فوق\s*الحاج|اكثر\s*من\s*الحاج|أكثر\s*من\s*الحاج|اكثر\s*من\s*اللازم|أكثر\s*من\s*اللازم/],
  ['return', /استرج|ارجاع|إرجاع|مرتجع|رجعت/],
  ['reject', /رفض|مرفوض/],
  ['damaged', /تالف|خرب|مكسور|منتهي/]
];
function govFlag_(msg) { const m = str_(msg); const out = []; GOV_FLAGS_.forEach(function (g) { if (g[1].test(m)) out.push(g[0]); }); return out; }
function getGovernance_(user, p) {
  p = p || {};
  const days = Math.max(1, Math.min(365, Math.floor(Number(p.days)) || 30)), since = Date.now() - days * 864e5, now = Date.now();
  const R = orderRules_();
  const all = queryRequests_({}), byId = {};
  all.forEach(function (r) { byId[r.id] = r; });
  const info = function (r) { return r ? { type: r.type, branch: r.branch, clinic: r.clinic, doctor: r.doctor, nurse: r.nurse, department: r.department } : {}; };
  // 1) مراحل متأخرة الآن
  const late = [];
  all.forEach(function (r) {
    if (isOff_(r.status) || r.status === ST.RECEIVED || r.backdated) return;
    slaOf_(r, R, now).forEach(function (x) {
      if (x.done || !x.late || round1_(x.hrs - x.target) < 0.1) return;
      const o = stageOwner_(r, x.k);
      late.push(Object.assign({ id: r.id, stage: x.k, hrs: x.hrs, target: x.target, over: round1_(x.hrs - x.target), role: o.role, who: o.who,
        start: x.start ? new Date(x.start) : '', due: x.start ? new Date(x.start + x.target * 36e5) : '', submittedAt: r.submittedAt || r.date }, info(r)));
    });
  });
  late.sort(function (a, b) { return b.over - a.over; });
  // 2) أصناف لم تُرسل بعد (طلبات أُرسل جزء منها)
  const unsent = all.filter(function (r) { return !isOff_(r.status) && r.sentQty > 0 && r.remainingQty > 0; }).map(function (r) {
    return Object.assign({ id: r.id, items: r.remainingItems || [], remainingQty: r.remainingQty, since: r.firstShipAt || r.lastShipAt, submittedAt: r.submittedAt || r.date }, info(r));
  }).sort(function (a, b) { return toMs_(a.since) - toMs_(b.since); });
  // 3) ملاحظات داخل الطلبات تحتاج انتباه
  const notes = [];
  read_('Comments').rows.forEach(function (c) {
    const id = str_(c.RequestID), r = byId[id], t = toMs_(c.Timestamp), msg = str_(c.Message);
    if (!r || t < since || !msg || /^(📦|🚚|↩️|⚠️ اعتُمد)/.test(msg) || str_(c.Role) === 'سواق' || str_(c.Author) === 'النظام') return;
    const fl = govFlag_(msg);
    if (fl.length) notes.push(Object.assign({ id: id, time: c.Timestamp, author: str_(c.Author), role: str_(c.Role), message: msg, flags: fl }, info(r)));
  });
  notes.sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); });
  // 4) البلاغات المفتوحة · مشاكل الاستلام · المرتجعات · الرفض عند الاستلام · رفض التموين لصنف
  const complaints = getComplaints_(user, true).filter(function (c) { return byId[c.requestId]; }).map(function (c) { return Object.assign({ id: c.requestId, time: c.time, author: c.author, ctype: c.type, message: c.message, progress: c.progress }, info(byId[c.requestId])); });
  const reqMap = byId;
  const issues = read_('ReceiptIssues').rows.filter(function (r) { return byId[str_(r.RequestID)] && [RI_ST.OPEN, RI_ST.FINANCE].indexOf(str_(r.Status)) !== -1; }).map(function (r) { const x = mapRcptIssue_(r, reqMap); x.id = x.request; return x; });
  const returns = getRequestReturns_(user).filter(function (x) { return byId[x.request] && (x.status === 'pending' || toMs_(x.createdAt) >= since); }).map(function (x) { const o = Object.assign({}, x); o.id = x.request; return Object.assign(o, info(byId[x.request])); });
  const rejects = receiptRejects_().filter(function (x) { return byId[x.id] && toMs_(x.time) >= since; });
  const procRejects = [];
  read_('RequestItems').rows.forEach(function (it) {
    const id = str_(it.RequestID);
    if (!it.RejectAt || !byId[id] || toMs_(it.RejectAt) < since) return;
    procRejects.push(Object.assign({ id: id, time: it.RejectAt, item: str_(it.ItemName), by: str_(it.RejectBy), note: str_(it.RejectNote), qty: Number(it.RejectQty) || 0 }, info(byId[id])));
  });
  procRejects.sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); });
  return { days: days, generatedAt: new Date(), late: late, unsent: unsent, notes: notes, complaints: complaints, issues: issues, returns: returns, rejects: rejects, procRejects: procRejects,
    counts: { late: late.length, unsent: unsent.length, notes: notes.length, complaints: complaints.length, issues: issues.length, returns: returns.filter(function (x) { return x.status === 'pending'; }).length, rejects: rejects.length, procRejects: procRejects.length } };
}
/** ملخص يومي للحوكمة لأصحاب الصلاحية (من cronTick_ مرة في اليوم) */
const GOV_DAY_KEY_ = 'GovDigestSentOn';
function govDigest_(now) {
  const today = riyadh_(now);
  let go = false;
  withLock_(function () {
    resetMemo_();
    const t = freshTable_('Settings'), row = t.rows.filter(function (r) { return str_(r.Key) === GOV_DAY_KEY_; })[0];
    if (row && str_(row.Value) === today) return;
    if (row) setCells_(t, row, { Value: today }); else append_('Settings', { Key: GOV_DAY_KEY_, Value: today, Notes: 'آخر يوم أُرسل فيه ملخص الحوكمة (لا يُعدَّل يدوياً)' });
    go = true;
  });
  if (!go) return -1;
  resetMemo_();
  const g = getGovernance_({ screen: 'admin', perms: PERMS.slice(), name: 'النظام' }, { days: 1 }), c = g.counts;
  const total = c.late + c.unsent + c.notes + c.complaints + c.issues + c.returns + c.rejects + c.procRejects;
  if (!total) return 0;
  const lines = [['مراحل متأخرة الآن', c.late], ['طلبات فيها أصناف لم تُرسل', c.unsent], ['ملاحظات تحتاج انتباه (آخر 24 ساعة)', c.notes], ['بلاغات مفتوحة', c.complaints],
    ['مشاكل استلام مفتوحة', c.issues], ['مرتجعات بانتظار التموين', c.returns], ['رفض عند الاستلام (24 ساعة)', c.rejects], ['أصناف رفضها التموين (24 ساعة)', c.procRejects]]
    .filter(function (x) { return x[1]; }).map(function (x) { return x[0] + ': ' + x[1]; });
  nk_('governance');
  notifyPerm_('governance', 'ملخص الحوكمة والمراقبة — ' + today + ' (' + total + ')', mailMsg_({ order: ['ar'], ar: { title: 'ملخص الحوكمة والمراقبة', lead: 'ما يحتاج متابعة اليوم:', lines: lines, foot: 'التفاصيل في تبويب «الحوكمة والمراقبة». وصلك لأن لديك صلاحية الحوكمة.' } }));
  return total;
}
function stageOf_(r) {
  if (isOff_(r.status) || r.status === ST.RECEIVED) return { stage: 'done', owner: '' };
  if (r.awaitingDoctor) return { stage: 'doctor', owner: 'doctor' };
  if (r.sentQty > 0 && r.remainingQty > 0) return { stage: 'partial', owner: 'procurement' };
  if (r.status === ST.SENT || r.pendingShipments > 0) return { stage: 'receipt', owner: 'nurse' };
  if ([ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV].indexOf(r.status) !== -1) return { stage: 'dispatch', owner: 'procurement' };
  return { stage: 'prep', owner: 'procurement' };
}

/**
 * متابعة التموين والمواعيد (للجودة ومن لديه صلاحية monitor):
 * المتأخرات والقريبة من الموعد، أداء التموين للشهر، ودورة الطلب الشهري الحالية لكل عيادة.
 */
function getMonitor_(user, opts) {
  opts = opts || {};
  const now = Date.now();
  // الفترة: شهر واحد (الافتراضي الشهر الحالي) · من شهر إلى شهر · الكل — الصفحة كلها تتبعها
  const curMonth = Utilities.formatDate(new Date(now), TZ, 'yyyy-MM'), okM = function (v) { return /^\d{4}-\d{2}$/.test(str_(v)); };
  let pFrom, pTo;
  if (opts.all) { pFrom = ''; pTo = ''; }
  else if (okM(opts.from) || okM(opts.to)) { pFrom = okM(opts.from) ? str_(opts.from) : ''; pTo = okM(opts.to) ? str_(opts.to) : ''; if (pFrom && pTo && pFrom > pTo) { const x = pFrom; pFrom = pTo; pTo = x; } }
  else { pFrom = pTo = okM(opts.month) ? str_(opts.month) : curMonth; }
  const month = pFrom && pFrom === pTo ? pFrom : '';
  const inP = function (v) { const m = monthOf_(v); return !!m && (!pFrom || m >= pFrom) && (!pTo || m <= pTo); };
  const all = queryRequests_({}).filter(function (r) { return !isOff_(r.status); });
  const inPeriodAll = all.filter(function (r) { return inP(r.submittedAt || r.date); });
  function row(r) {
    const s = stageOf_(r);
    return { id: r.id, type: r.type, branch: r.branch, clinic: r.clinic, doctor: r.doctor, nurse: r.nurse, status: r.status,
      submittedAt: r.submittedAt || r.date, dueAt: r.dueAt, stage: s.stage, owner: s.owner, lateSubmit: r.lateSubmit,
      hoursLate: r.overdue ? round1_((now - toMs_(r.dueAt)) / 36e5) : 0,
      hoursLeft: !r.overdue ? round1_((toMs_(r.dueAt) - now) / 36e5) : 0,
      remainingQty: r.remainingQty, sentQty: r.sentQty };
  }
  // المتأخر والقريب من الموعد: طلبات الفترة المختارة فقط
  const late = inPeriodAll.filter(function (r) { return r.overdue; }).map(row).sort(function (a, b) { return b.hoursLate - a.hoursLate; });
  const atRisk = inPeriodAll.filter(function (r) { return r.atRisk; }).map(row).sort(function (a, b) { return a.hoursLeft - b.hoursLeft; });

  // أداء التموين للشهر المختار (حسب شهر الرفع)
  const H = 36e5;
  function hrs(a, b) { const x = toMs_(a), y = toMs_(b); return x && y && y >= x ? (y - x) / H : null; }
  function avg(a) { return a.length ? round1_(a.reduce(function (x, y) { return x + y; }, 0) / a.length) : null; }
  const inMonth = inPeriodAll.filter(function (r) { return !r.backdated; });
  const RULES = orderRules_();
  const toPrep = [], toSend = [], toRecv = [], emergencyHrs = [];
  let received = 0, onTime = 0, lateSubmits = 0, monthly = 0, emergency = 0;
  inMonth.forEach(function (r) {
    const clearedAt = r.approvedAt || (!r.needsReview ? (r.submittedAt || r.date) : '');
    const sentAt = r.sentAt || r.lastShipAt;
    const a = hrs(clearedAt, r.prepAt || sentAt); if (a !== null) toPrep.push(a);
    const b = hrs(r.prepAt, sentAt); if (b !== null) toSend.push(b);
    const c = hrs(sentAt, r.receivedAt); if (c !== null) toRecv.push(c);
    if (r.type === 'طارئ') { emergency++; const e = hrs(r.submittedAt || r.date, sentAt); if (e !== null) emergencyHrs.push(e); }
    else { monthly++; if (r.lateSubmit) lateSubmits++; }
    if (r.status === ST.RECEIVED) { received++; if (!r.lateReceipt) onTime++; }
  });
  // مؤشرات أداء المراحل للشهر: المكتمل، نسبة الالتزام بالوقت المستهدف، المتوسط — للشهري والطارئ
  const sla = SLA_STAGES_.map(function (k) {
    const o = { k: k, lateNow: 0 };
    ['monthly', 'emergency'].forEach(function (ty) {
      o[ty] = { n: 0, onTime: 0, sum: 0, target: slaTarget_(RULES, k, ty === 'emergency' ? 'طارئ' : 'شهري') };
    });
    return o;
  });
  const slaLate = [];
  inMonth.forEach(function (r) {
    slaOf_(r, RULES, now).forEach(function (x) {
      if (!x.done) return;
      const b = sla[SLA_STAGES_.indexOf(x.k)][r.type === 'طارئ' ? 'emergency' : 'monthly'];
      b.n++; b.sum += x.hrs; if (!x.late) b.onTime++;
    });
  });
  inPeriodAll.forEach(function (r) {
    if (!r.slaLate) return;
    sla[SLA_STAGES_.indexOf(r.slaLate.k)].lateNow++;
    const s = stageOf_(r);
    slaLate.push({ id: r.id, type: r.type, branch: r.branch, clinic: r.clinic, doctor: r.doctor, nurse: r.nurse, status: r.status, owner: s.owner,
      stage: r.slaLate.k, hrs: r.slaLate.hrs, target: r.slaLate.target, over: round1_(r.slaLate.hrs - r.slaLate.target) });
  });
  sla.forEach(function (o) {
    ['monthly', 'emergency'].forEach(function (ty) {
      const b = o[ty];
      b.rate = b.n ? Math.round(b.onTime / b.n * 100) : null; b.avg = b.n ? round1_(b.sum / b.n) : null; delete b.sum;
    });
  });
  slaLate.sort(function (a, b) { return b.over - a.over; });
  const kpis = {
    month: month, requests: inMonth.length, monthly: monthly, emergency: emergency, received: received,
    onTimeRate: received ? Math.round(onTime / received * 100) : null,
    lateNow: late.length, atRisk: atRisk.length, lateSubmits: lateSubmits,
    lateProcurement: late.filter(function (x) { return x.owner === 'procurement'; }).length,
    avgClearToPrepHrs: avg(toPrep), avgPrepToSendHrs: avg(toSend), avgSendToReceiveHrs: avg(toRecv), avgEmergencyHrs: avg(emergencyHrs),
    // زمن الطارئ (من الرفع إلى الإرسال): نسبة ما أُرسل خلال ساعتين، ونسبة ما أُرسل ضمن الحد الأقصى 48 ساعة
    emergencySent: emergencyHrs.length,
    emergencyFastRate: emergencyHrs.length ? Math.round(emergencyHrs.filter(function (h) { return h <= Math.min(EMERGENCY_FAST_HOURS, RULES.emergencyHours); }).length / emergencyHrs.length * 100) : null,
    emergencyOnTimeRate: emergencyHrs.length ? Math.round(emergencyHrs.filter(function (h) { return h <= RULES.emergencyHours; }).length / emergencyHrs.length * 100) : null
  };

  // دورة الطلب الشهري حسب الطبيب لشهر الفترة (أو آخر شهر فيها؛ «الكل» = الشهر الحالي): هل رُفع طلبه الشهري؟ ومتى؟
  const cycleMonth = month || pTo || curMonth;
  const today = cycleMonth < curMonth ? 99 : cycleMonth > curMonth ? 0 : Number(Utilities.formatDate(new Date(now), TZ, 'dd'));
  const passed = today > RULES.winEnd;
  const cycleRef = cycleMonth === curMonth ? now : new Date(cycleMonth + '-' + ('0' + RULES.winStart).slice(-2) + 'T12:00:00+03:00').getTime();
  const byDoc = {};
  all.forEach(function (r) {
    // الطلب الشهري فقط: لا الطارئ ولا الطلب السابق المُدخل بأثر رجعي (ليس رفعاً لهذا الشهر) — لكل طبيب في كل فرع
    if (!isEmergencyType_(r.type) && !r.backdated && r.doctor && monthOf_(r.submittedAt || r.date) === cycleMonth) {
      const k = r.doctor + '|' + (r.branch || '');
      (byDoc[k] = byDoc[k] || []).push(r);
    }
  });
  // كل طبيب مرة لكل فرع يعمل به (فروعه المحددة، وإلا فروع عياداته + أي فرع رُفع له منه هذا الشهر)
  const pairs = [];
  allDoctors_().forEach(function (d) {
    const db = doctorBranches_(d.name), brs = db.list.slice();
    if (!db.explicit) Object.keys(byDoc).forEach(function (k) { const p = k.split('|'); if (p[0] === d.name && brs.indexOf(p[1]) === -1) brs.push(p[1]); });
    if (!brs.length) brs.push(clinicBranch_(d.clinic) || '');
    brs.forEach(function (b) { pairs.push({ d: d, branch: b }); });
  });
  // مدير الفرع: فرعه فقط
  const cycle = pairs.filter(function (x) { return !SCOPE_BRANCH_ || !x.branch || inScope_(x.branch); }).map(function (x) {
    const d = x.d, rs = byDoc[d.name + '|' + x.branch] || [];
    const first = rs[rs.length - 1];
    return { doctor: d.name, branch: x.branch, clinic: d.clinic, nurse: d.nurse, count: rs.length,
      lateSubmit: !!first && first.lateSubmit, submittedAt: first ? first.submittedAt || first.date : '',
      state: rs.length ? (first.lateSubmit ? 'late' : 'ok') : (passed ? 'missing' : 'pending') };
  }).sort(function (a, b) {
    const o = { missing: 0, late: 1, pending: 2, ok: 3 };
    return o[a.state] - o[b.state] || a.doctor.localeCompare(b.doctor) || String(a.branch).localeCompare(String(b.branch));
  });
  return {
    now: new Date(now), period: { month: month, from: pFrom, to: pTo, all: !pFrom && !pTo },
    late: late, atRisk: atRisk, kpis: kpis, sla: sla, slaLate: slaLate, rcvRejects: receiptRejects_(inP),
    cycle: { month: cycleMonth, window: [RULES.winStart, RULES.winEnd], today: today, open: today >= RULES.winStart && today <= RULES.winEnd,
      due: new Date(monthlyDue_(cycleRef, RULES) - 864e5 + 1), doctors: cycle, missing: cycle.filter(function (c) { return !c.count; }).length,
      lateSubmits: cycle.filter(function (c) { return c.state === 'late'; }).length, passed: passed },
    rules: { window: [RULES.winStart, RULES.winEnd], emergencyHours: RULES.emergencyHours, emergencyFastHours: Math.min(EMERGENCY_FAST_HOURS, RULES.emergencyHours), atRiskDays: AT_RISK_DAYS, dispatchDay: RULES.dispatchDay }
  };
}

/**
 * تنبيه على طلب متأخر — يصل لصاحب المرحلة الحالية («أين يقف»):
 * بانتظار استلام العيادة ← الممرضة · بانتظار اعتماد الطبيب ← الطبيب · التجهيز/الإرسال ← التموين.
 * يُضاف تعليق على الطلب ويُرسل الإيميل للجهة المسؤولة فقط.
 */
function nudgeProcurement_(user, requestId, message) {
  const g = guardSee_(user, requestId);
  const r = queryRequests_({}).filter(function (x) { return x.id === g.req.id; })[0] || g.req;
  const owner = stageOf_(r).owner || 'procurement';
  const ownerAr = { nurse: 'التمريض', doctor: 'الطبيب', procurement: 'التموين' }[owner] || 'التموين';
  message = clean_(message, 500) || (owner === 'nurse' ? 'يرجى تأكيد استلام الطلب والتوقيع من داخل النظام — تجاوز الموعد المحدد.'
    : owner === 'doctor' ? 'يرجى اعتماد الطلب — تجاوز الموعد المحدد.' : 'يرجى الإسراع في إنهاء هذا الطلب — تجاوز الموعد المحدد.');
  append_('Comments', { Timestamp: new Date(), RequestID: g.req.id, Author: user.name, Role: user.role, Message: '⏰ (' + ownerAr + ') ' + message });
  logAction_(g.req.id, 'تنبيه ' + ownerAr + ' (متابعة)', user.name);
  const subject = '⏰ متابعة طلب متأخر - ' + g.req.id;
  const body = user.name + ' (' + user.role + ') يطلب الإسراع في الطلب ' + g.req.id + ' — ' + (g.req.doctor || g.req.clinic) +
    (g.req.clinic && g.req.doctor ? ' / ' + g.req.clinic : '') + (g.req.branch ? ' / فرع ' + g.req.branch : '') + '.\n\n' + message;
  let to = '', emailed = true;
  nk_('nudge'); if (owner === 'nurse') { to = g.req.nurse; emailed = notifyUser_(to, subject, body); }
  else if (owner === 'doctor' && doctorAccounts_()[g.req.doctor]) { to = doctorAccounts_()[g.req.doctor]; emailed = notifyUser_(to, subject, body); }
  else notifyProcurement_(r.department, subject, body);
  // بدون إيميل مسجل: يبقى التنبيه تعليقاً على الطلب يراه صاحبه في النظام
  return { owner: owner, to: to, emailed: emailed, comments: comments_(g.req.id) };
}

/**
 * ملخص يومي بالمتأخرات للتموين ولمن لديه صلاحية المتابعة (الجودة…).
 * يعمل من مشغّل زمني يومي (installTriggers). لا يرسل شيئاً إن لم يوجد تأخير.
 * الاستدعاء اليدوي من المتصفح يُتجاهل (المشغّل يمرر triggerUid).
 */
function dailyDigest(e) {
  if (!e || !e.triggerUid) return 0;
  try { extOrderReminders_(Date.now()); } catch (err) { console.error(err); }
  return sendDigest_();
}
function sendDigest_() {
  const m = getMonitor_({}, { all: true }); // الملخص اليومي: كل المتأخرات أياً كان شهرها
  if (!m.late.length && !m.atRisk.length) return 0;
  const line = function (r) {
    return '- ' + r.id + ' · ' + (r.doctor || r.clinic) + (r.branch ? ' · ' + r.branch : '') + ' · ' + r.type +
      ' · ' + (r.hoursLate ? 'متأخر ' + Math.round(r.hoursLate) + ' ساعة' : 'باقي ' + Math.round(r.hoursLeft) + ' ساعة') + ' (' + STAGE_AR_[r.stage] + ')';
  };
  const body = (m.late.length ? 'طلبات تجاوزت الموعد (' + m.late.length + '):\n' + m.late.map(line).join('\n') + '\n\n' : '') +
    (m.atRisk.length ? 'قريبة من الموعد ولم تُرسل بعد (' + m.atRisk.length + '):\n' + m.atRisk.map(line).join('\n') : '');
  const subject = '⏰ متابعة المواعيد: ' + m.late.length + ' متأخر · ' + m.atRisk.length + ' قريب من الموعد';
  nk_('digest'); notifyRole_('procurement', subject, body);
  notifyPerm_('monitor', subject, body);
  return m.late.length + m.atRisk.length;
}
const STAGE_AR_ = { doctor: 'بانتظار اعتماد الطبيب', prep: 'بانتظار التجهيز', dispatch: 'بانتظار الإرسال', partial: 'متبقي من الإرسال', receipt: 'بانتظار استلام العيادة', done: 'مكتمل' };

/** يثبّت المشغّل اليومي للملخص (مرة واحدة؛ يُستدعى من setupSheets أو يدوياً من المحرر) */
function installTriggers() {
  const names = ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); });
  const hasDigest = names.indexOf('dailyDigest') !== -1, hasChange = names.indexOf('onSheetChange') !== -1;
  const hasBackup = names.indexOf('dailyBackup') !== -1;
  if (!hasDigest) ScriptApp.newTrigger('dailyDigest').timeBased().everyDays(1).atHour(8).inTimezone(TZ).create();
  if (!hasBackup) ScriptApp.newTrigger('dailyBackup').timeBased().everyDays(1).atHour(2).inTimezone(TZ).create();
  // حذف/إدراج صفوف يدوياً (مثل حذف عيادة) لا يُطلق onEdit — هذا المشغّل يلتقطه فيظهر التغيير فوراً
  if (!hasChange) ScriptApp.newTrigger('onSheetChange').forSpreadsheet(ss_()).onChange().create();
  return !hasDigest || !hasChange || !hasBackup;
}

/* =====================================================================
 *  النسخ الاحتياطي: نسخة كاملة من الشيت كل ليلة في مجلد Drive مستقل (آخر 30 نسخة)
 * ===================================================================== */
const BACKUP_FOLDER_ = 'مسار — نسخ احتياطية';
const BACKUP_PREFIX_ = 'مسار — نسخة ';
const BACKUP_KEEP_ = 30;

function backupFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('backup:folder');
  if (id) {
    try { const f = DriveApp.getFolderById(id); if (!(f.isTrashed && f.isTrashed())) return f; } catch (e) { /* حُذف؟ ننشئه من جديد */ }
  }
  const it = DriveApp.getFoldersByName(BACKUP_FOLDER_);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER_);
  props.setProperty('backup:folder', folder.getId());
  return folder;
}

/** مشغّل ليلي (الساعة 2 فجراً) — يُثبَّت عبر installTriggers */
function dailyBackup() { return runBackup_('النظام (تلقائي)'); }

function runBackup_(by) {
  const props = PropertiesService.getScriptProperties();
  const folder = backupFolder_();
  const name = BACKUP_PREFIX_ + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  const copy = DriveApp.getFileById(ss_().getId()).makeCopy(name, folder);
  // الاحتفاظ بآخر 30 نسخة فقط (الأقدم تذهب لسلة Drive وتبقى فيها 30 يوماً)
  const list = [];
  const it = folder.getFiles();
  while (it.hasNext()) { const f = it.next(); if (String(f.getName()).indexOf(BACKUP_PREFIX_) === 0) list.push(f); }
  list.sort(function (a, b) { return toMs_(b.getDateCreated()) - toMs_(a.getDateCreated()); });
  list.slice(BACKUP_KEEP_).forEach(function (f) { try { f.setTrashed(true); } catch (e) { console.error(e); } });
  const last = { at: new Date().toISOString(), name: name, url: copy.getUrl(), by: str_(by), kept: Math.min(list.length, BACKUP_KEEP_) };
  props.setProperty('backup:last', JSON.stringify(last));
  logAction_('', 'نسخة احتياطية: ' + name, str_(by));
  flushDirty_();
  return backupStatus_();
}

function backupStatus_() {
  const props = PropertiesService.getScriptProperties();
  let last = null;
  try { last = JSON.parse(props.getProperty('backup:last') || 'null'); } catch (e) { last = null; }
  const folderId = props.getProperty('backup:folder');
  const auto = (function () { try { return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'dailyBackup'; }); } catch (e) { return null; } })();
  return { last: last, keep: BACKUP_KEEP_, auto: auto, folderUrl: folderId ? 'https://drive.google.com/drive/folders/' + folderId : '' };
}

/** مشغّل onChange: أي تغيير بنيوي (حذف/إدراج صفوف أو أعمدة) يُبطل كاش تبويبات الإعداد والتبويب النشط */
function onSheetChange(e) {
  try {
    // تعديل خلية عادي يلتقطه onEdit لتبويبه فقط — هنا التغييرات البنيوية فقط (حذف/إدراج صفوف أو أعمدة…).
    // بدون هذا الشرط كانت كل خلية يعدّلها موظف في الشيت تُبطل كاش كل تبويبات الإعداد فيبطؤ الدخول والتفاصيل للجميع.
    const type = e && e.changeType;
    if (type === 'EDIT' || type === 'FORMAT') return;
    LOOKUP_SHEETS_.forEach(bumpVersion_);
    const sh = e && e.source && e.source.getActiveSheet && e.source.getActiveSheet();
    if (sh && LOOKUP_SHEETS_.indexOf(sh.getName()) === -1) bumpVersion_(sh.getName());
  } catch (err) { /* تجاهل */ }
}

/* =====================================================================
 *  المالية: الصرف والتكلفة + أسعار الكتالوج
 * ===================================================================== */

function getFinance_(user, opts) {
  opts = opts || {};
  const rep = getStatsReport_(user, opts);
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  const branch = str_(opts.branch);
  const price = {};
  // نفس قاعدة التقارير: العهدة لا تُحسب قيمتها كمستهلك (وإلا «التوفير» = المطلوب − المعتمد يتضخم بقيمة العهدة)
  getCatalog_(true).forEach(function (c) { price[c.name.toLowerCase()] = c.asset ? 0 : (Number(c.price) || 0); });
  const pr = function (n) { return price[str_(n).toLowerCase()] || 0; };
  const seen = {}; // رقم طلب مكرر (استيراد قديم): أصنافه مربوطة بالرقم فتُحسب مرة واحدة لا مرتين
  const all = queryRequests_({}).filter(function (r) {
    if (isOff_(r.status) || (branch && r.branch !== branch) || seen[r.id]) return false;
    return (seen[r.id] = true);
  });
  const byId = {}, inRange = {};
  all.forEach(function (r) {
    byId[r.id] = r;
    const ms = periodMs_(r); // الشهري بشهر الطلب (الصرف)، الطارئ بتاريخ رفعه
    if ((!from || ms >= from.getTime()) && (!to || ms <= to.getTime())) inRange[r.id] = r;
  });
  let requested = 0, received = 0, returned = 0, dispatched = 0;
  // «المعتمد» = ما اعتمده الطبيب (أو لا يحتاج اعتماده) فقط · ما زال لدى الطبيب يظهر منفصلاً
  // «التوفير من المراجعة» = المطلوب − المعتمد في الطلبات المعتمدة نفسها
  let approved = 0, reqCleared = 0, docCleared = 0, pendingDoc = 0, cutAfter = 0;
  const byType = {}, byTypeRcv = {};
  // أصناف حلّ محلها بديل معتمد: لا تدخل في «وفر المراجعة» (ليست قراراً من الطبيب بتقليل الكمية)
  const replacedBy = {};
  read_('RequestItems').rows.forEach(function (it) { if (str_(it.SubstituteOf) && str_(it.SubStatus) === SUB_ST.OK) replacedBy[str_(it.RequestID) + '|' + str_(it.SubstituteOf)] = true; });
  // اتجاه 12 شهراً (قيمة المعتمد حسب شهر الرفع) — مستقل عن الفترة المختارة، وبنفس قاعدة بطاقة «المعتمد»
  const byMonth = {};
  const lineP = {}; // سعر واحد لكل سطر في كل البطاقات: المثبّت عند الاستلام، وإلا الكتالوج الحالي
  read_('RequestItems').rows.forEach(function (it) {
    const id = str_(it.RequestID), p = unitPrice_(it, pr(it.ItemName));
    lineP[id + '|' + str_(it.ItemName)] = p;
    const any = byId[id];
    if (any && !any.awaitingDoctor) { const m = any.orderMonth || monthOf_(any.submittedAt || any.date); byMonth[m] = (byMonth[m] || 0) + targetQty_(it) * p; }
    const r = inRange[id];
    if (!r) return;
    requested += (num_(it.RequestedQty) || 0) * p;
    const up = p; // المستلم بسعر الاستلام المثبّت
    received += grossReceivedQty_(it) * up; returned += returnedQty_(it) * up;
    const t = r.type || '—';
    byTypeRcv[t] = round2_((byTypeRcv[t] || 0) + receivedQty_(it) * up); // صافي المستلم لكل نوع — بنفس قاعدة «صافي المستلم»
    if (r.awaitingDoctor) { pendingDoc += targetQty_(it) * p; return; }
    approved += targetQty_(it) * p;
    // ما اعتمده الطبيب قبل أي رفض/حذف/إلغاء متبقٍ بعد الاعتماد (الكمية السابقة محفوظة في RejectQty)
    const before = it.RejectAt ? (str_(it.RejectQty) !== '' && !isNaN(num_(it.RejectQty)) ? num_(it.RejectQty) : num_(it.RequestedQty) || 0) : targetQty_(it);
    if (it.RejectAt) cutAfter += Math.max(0, before - targetQty_(it)) * p;
    if (!str_(it.SubstituteOf) && !replacedBy[id + '|' + str_(it.ItemName)]) { reqCleared += (num_(it.RequestedQty) || 0) * p; docCleared += before * p; }
    byType[t] = round2_((byType[t] || 0) + targetQty_(it) * p); // جزء من «المعتمد»
  });
  // المُرسل = المشحون فعلاً: النقص المعتمد في الشحنة (ShortQty) يُعاد إرساله بشحنة تابعة فلا يُحسب مرتين
  read_('ShipmentItems').rows.forEach(function (s) { if (inRange[str_(s.RequestID)]) dispatched += Math.max(0, (num_(s.Qty) || 0) - Math.max(0, num_(s.ShortQty) || 0)) * (lineP[str_(s.RequestID) + '|' + str_(s.ItemName)] !== undefined ? lineP[str_(s.RequestID) + '|' + str_(s.ItemName)] : pr(s.ItemName)); });
  const now = new Date(), trend = [];
  for (let i = 11; i >= 0; i--) {
    const m = Utilities.formatDate(new Date(now.getFullYear(), now.getMonth() - i, 15), TZ, 'yyyy-MM');
    trend.push({ month: m, value: round2_(byMonth[m] || 0) });
  }
  return {
    from: rep.from, to: rep.to, branch: branch, generatedAt: new Date(),
    summary: { requests: rep.summary.requests - rep.summary.rejected - rep.summary.cancelled, requested: round2_(requested), approved: round2_(approved), pendingDoctor: round2_(pendingDoc),
      dispatched: round2_(dispatched), received: round2_(Math.max(0, received - returned)), receivedGross: round2_(received), returned: round2_(returned), reviewSaving: round2_(Math.max(0, reqCleared - docCleared)), cutAfterApproval: round2_(cutAfter),
      avgValue: rep.summary.avgValue, value: rep.summary.value, emergency: rep.summary.emergency },
    byType: byType, byTypeReceived: byTypeRcv, branches: rep.branches, clinics: rep.clinics, doctors: rep.doctors, billing: rep.billing, docBranches: rep.docBranches, docTypes: rep.docTypes, topItems: rep.topItems,
    badPrices: rep.badPrices, trend: trend
  };
}

/**
 * سماح مؤقت لحسابات تموين محددة بتصدير «حسبة الأطباء» (عند طلب المدير المالي جرداً) — يفعّله الأدمن ويشيله بضغطة.
 * Settings ← FinExportGrants = {"Ahmed": {"until": "2026-12-31", "by": "المدير", "at": "…"}} · until فارغ = حتى يشيله الأدمن
 */
const FIN_EXPORT_KEY_ = 'FinExportGrants';
function finExportGrants_() {
  if (MEMO_.finEx) return MEMO_.finEx;
  let o = {};
  try { o = JSON.parse(str_(getSetting_(FIN_EXPORT_KEY_, '')) || '{}') || {}; } catch (e) { o = {}; }
  return (MEMO_.finEx = o && typeof o === 'object' && !Array.isArray(o) ? o : {});
}
function finExportOk_(name) {
  const g = finExportGrants_()[str_(name)];
  return !!g && (!g.until || riyadh_(Date.now()) <= g.until);
}
function getFinExportGrants_(user) {
  const g = finExportGrants_(), today = riyadh_(Date.now());
  return read_('Users').rows.filter(function (r) { return str_(r.Name) && roleScreen_(r.Role) === 'procurement'; }).map(function (r) {
    const n = str_(r.Name), x = g[n];
    return { name: n, department: normDept_(r.Department), on: !!x && (!x.until || today <= x.until), until: x ? x.until || '' : '', by: x ? x.by || '' : '', at: x ? x.at || '' : '', expired: !!x && !!x.until && today > x.until };
  }).sort(function (a, b) { return (b.on - a.on) || a.name.localeCompare(b.name); });
}
function setFinExportGrant_(user, name, on, until) {
  name = str_(name); until = str_(until);
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('ERR_BAD_DATE');
  const u = read_('Users').rows.filter(function (r) { return str_(r.Name) === name; })[0];
  if (!u || roleScreen_(u.Role) !== 'procurement') throw new Error('ERR_NOT_FOUND');
  withLock_(function () {
    const g = JSON.parse(JSON.stringify(finExportGrants_()));
    if (on) g[name] = { until: until, by: user.name, at: new Date().toISOString() }; else delete g[name];
    const t = read_('Settings'), js = JSON.stringify(g), row = t.rows.filter(function (r) { return str_(r.Key) === FIN_EXPORT_KEY_; })[0];
    if (!row) append_('Settings', { Key: FIN_EXPORT_KEY_, Value: js, Notes: 'حسابات التموين المسموح لها تصدير حسبة الأطباء مؤقتاً (until = آخر يوم)' });
    else setCells_(t, row, { Value: js });
    logAction_('', (on ? 'سماح تصدير حسبة الأطباء لـ ' + name + (until ? ' حتى ' + until : '') : 'إلغاء سماح تصدير حسبة الأطباء عن ' + name), user.name);
  });
  resetMemo_();
  return getFinExportGrants_(user);
}

/** شيت كل الأطباء للفترة والفرع: كم صنف وكم ماتيريال وكم مستهلك (من المستلم الصافي) — للمالية، وللتموين بسماح الأدمن */
function getDoctorTypes_(user, opts) {
  opts = opts || {};
  if (user.screen === 'procurement' && !user.finView) throw new Error('ERR_FIN_EXPORT_OFF');
  const rep = getStatsReport_(user, { from: opts.from, to: opts.to, branch: opts.branch });
  return { from: rep.from, to: rep.to, branch: str_(opts.branch), generatedAt: new Date(), doctors: rep.docTypes, byBranch: rep.docTypesByBranch, branches: getBranches_(), noPrices: !!NO_PRICES_ };
}

/** قائمة الأسعار كما في تبويب ItemsCatalog (مع التنبيه على الخلايا الخاطئة) */
function getPriceList_() {
  return read_('ItemsCatalog').rows.filter(function (r) { return str_(r.ItemName); }).map(function (r) {
    return { name: str_(r.ItemName), commercial: str_(r.CommercialName), category: str_(r.Category),
      price: price_(r.Price), issue: priceProblem_(r.Price) };
  });
}

/** تعديل سعر صنف: يُكتب مباشرة في عمود Price بتبويب ItemsCatalog (بتنسيق رقمي حتى لا يتحول لتاريخ) */
function setItemPrice_(user, item, value) {
  item = str_(item);
  const n = num_(value);
  if (!item) throw new Error('ERR_REQUIRED');
  if (!(n >= 0 && n <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE');
  const v = round2_(n);
  return withLock_(function () {
    const t = read_('ItemsCatalog');
    const row = t.rows.filter(function (r) { return str_(r.ItemName).toLowerCase() === item.toLowerCase(); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const old = row.Price;
    const sh = sheet_('ItemsCatalog');
    sh.getRange(row._row, t.col.Price + 1).setNumberFormat('#,##0.00').setValue(v);
    row.Price = v;
    markDirty_('ItemsCatalog');
    logAction_('', 'تعديل سعر: ' + str_(row.ItemName) + ' ' + (isDate_(old) ? '(خلية تاريخ)' : str_(old) || '—') + ' ← ' + v, user.name);
    return { name: str_(row.ItemName), price: v, issue: '' };
  });
}

/**
 * الأصناف الأكثر طلباً لكل طبيب في شهر (المالية والجودة والأدمن):
 * لكل طبيب: عدد مرات طلب كل صنف (عدد الطلبات التي فيها الصنف) ومجموع الكمية المطلوبة.
 * الملغي والمرفوض لا يُحسب. opts = { month: 'yyyy-MM' (افتراضي هذا الشهر), doctor, branch }
 */
function getDoctorItemStats_(user, opts) {
  opts = opts || {};
  const now = riyadh_(Date.now()).slice(0, 7);
  const month = /^\d{4}-\d{2}$/.test(str_(opts.month)) ? str_(opts.month) : now;
  const doctor = str_(opts.doctor), branch = str_(opts.branch);
  const reqs = queryRequests_(withArchive_({}, { archive: true })).filter(function (r) {
    return r.doctor && !isOff_(r.status) && (r.orderMonth || monthOf_(r.submittedAt || r.date)) === month && (!doctor || r.doctor === doctor) && (!branch || r.branch === branch);
  });
  const items = itemsByRequest_(), by = {};
  reqs.forEach(function (r) {
    const d = by[r.doctor] || (by[r.doctor] = { doctor: r.doctor, clinics: {}, requests: 0, emergency: 0, items: {} });
    d.requests++; if (r.type === 'طارئ') d.emergency++;
    if (r.clinic) d.clinics[r.clinic] = true;
    const seen = {};
    (items[r.id] || []).forEach(function (it) {
      const n = str_(it.ItemName); if (!n) return;
      const x = d.items[n] || (d.items[n] = { item: n, times: 0, qty: 0 });
      if (!seen[n]) { x.times++; seen[n] = true; }
      x.qty += Math.max(0, Math.floor(num_(it.RequestedQty) || 0));
    });
  });
  // آخر 12 شهراً للاختيار
  const months = [];
  for (let i = 0, y = Number(now.slice(0, 4)), m = Number(now.slice(5, 7)); i < 12; i++) {
    months.push(y + '-' + ('0' + m).slice(-2));
    m--; if (!m) { m = 12; y--; }
  }
  const doctors = Object.keys(by).map(function (k) {
    const d = by[k];
    const list = Object.keys(d.items).map(function (n) { return d.items[n]; }).sort(function (a, b) { return b.times - a.times || b.qty - a.qty || a.item.localeCompare(b.item); });
    return { doctor: d.doctor, clinics: Object.keys(d.clinics), requests: d.requests, emergency: d.emergency, itemCount: list.length, items: list.slice(0, doctor ? 200 : 25) };
  });
  return { month: month, months: months, doctor: doctor, doctors: doctors,
    allDoctors: allDoctors_().map(function (d) { return d.name; }).sort() };
}

function itemsByRequest_() {
  const out = {};
  read_('RequestItems').rows.forEach(function (r) { (out[str_(r.RequestID)] = out[str_(r.RequestID)] || []).push(r); });
  return out;
}

/**
 * رقم شحنة كل صنف مُرسل. الأصناف القديمة (قبل عمود DispatchBatch) تُرقَّم حسب وقت إرسالها.
 * يعيد { of: function(row) -> رقم الشحنة أو 0, count: عدد الشحنات }
 */
function batchesOf_(rows) {
  let max = 0;
  rows.forEach(function (r) { const b = Number(r.DispatchBatch) || 0; if (r.DispatchedAt && b > max) max = b; });
  const legacy = {};
  rows.filter(function (r) { return r.DispatchedAt && !(Number(r.DispatchBatch) > 0); })
    .map(function (r) { return toMs_(r.DispatchedAt); })
    .sort(function (a, b) { return a - b; })
    .forEach(function (ms) { if (!legacy[ms]) legacy[ms] = ++max; });
  return {
    of: function (r) {
      if (!r.DispatchedAt) return 0;
      return Number(r.DispatchBatch) > 0 ? Number(r.DispatchBatch) : legacy[toMs_(r.DispatchedAt)];
    },
    count: max
  };
}

/*
 * قوائم الشاشات: كل الطلبات المفتوحة + المكتملة (مستلمة/مرفوضة) خلال آخر 60 يوماً.
 * الأقدم تُجلب عند الطلب فقط ({ archive: true }) — حتى لا يكبر الرد والصفحة مع آلاف الطلبات.
 */
const ARCHIVE_DAYS = 60;
function withArchive_(filters, opts) {
  filters = filters || {};
  if (!(opts && opts.archive === true)) filters.recent = true;
  return filters;
}
function getRequestsApi_(user, filters) {
  filters = filters || {};
  const list = queryRequests_(withArchive_({ status: filters.status, clinic: filters.clinic, branch: filters.branch, nurse: filters.nurse, month: filters.month }, filters));
  // تموين الأسنان يرى طلبات الأسنان، وتموين الجلدية طلبات الجلدية (والمشتركة للجميع)
  const dept = user.screen === 'procurement' ? userDept_(user) : '';
  const out = dept ? list.filter(function (r) { return deptMatch_(dept, r.department); }) : list;
  markExtWait_(out, user.screen === 'procurement' || user.screen === 'admin'); // أسماء الموردين للتموين والأدمن فقط
  withStageNow_(out);
  // شحنات الطلب اللي عند السواقين الآن (لتغيير السواق من بطاقة الطلب نفسه)
  try {
    const tr = {};
    shipTasks_().forEach(function (x) { (tr[x.request] = tr[x.request] || []).push({ key: x.key, batch: x.batch, driver: x.pickedBy || x.assigned || '', picked: !!x.pickedBy }); });
    out.forEach(function (r) { if (tr[r.id]) r.transit = tr[r.id]; });
  } catch (e) { /* اختياري */ }
  return out;
}
/**
 * «بانتظار المورد الخارجي»: الطلب فيه ولو صنف واحد ينتظر المورد —
 * في طلبية خارجية لم تصل (مسودة أو أُرسلت للمندوب)، أو حالة الصنف «بانتظار المندوب»، أو الطلب كله «بانتظار المندوب».
 */
function markExtWait_(list, showSupplier) {
  const live = {};
  list.forEach(function (r) { if (r.status !== ST.RECEIVED && !isOff_(r.status)) live[r.id] = r; });
  if (!Object.keys(live).length) return;
  const open = {};
  read_('ExtOrders').rows.forEach(function (o) { const st = str_(o.Status) || EO_ST.DRAFT; if (str_(o.OrderID) && (st === EO_ST.DRAFT || st === EO_ST.SENT)) open[str_(o.OrderID)] = { id: str_(o.OrderID), supplier: str_(o.Supplier), sent: st === EO_ST.SENT, expected: str_(o.ExpectedAt) ? ymdStr_(o.ExpectedAt) : '' }; });
  // المتبقي لكل صنف = المستهدف − المرسل فعلاً: الصنف اللي انرسل كامل ما يظهر في «بانتظار المورد»
  const sent = {}, target = {}, names = {};
  read_('ShipmentItems').rows.forEach(function (x) { const id = str_(x.RequestID); if (!live[id]) return; const k = id + '|' + str_(x.ItemName); sent[k] = (sent[k] || 0) + Math.max(0, (num_(x.Qty) || 0) - Math.max(0, num_(x.ShortQty) || 0)); });
  read_('RequestItems').rows.forEach(function (x) { const id = str_(x.RequestID); if (!live[id]) return; const k = id + '|' + str_(x.ItemName); target[k] = targetQty_(x); (names[id] = names[id] || []).push(str_(x.ItemName)); });
  const left = function (id, n) { const k = id + '|' + n; return Math.max(0, (target[k] || 0) - (sent[k] || 0)); };
  const w = {};
  const line = function (id, n, o) {
    if (!left(id, n)) return;
    const h = w[id] || (w[id] = {}), l = h[n] || (h[n] = { item: n, remaining: left(id, n), sent: sent[id + '|' + n] || 0, target: target[id + '|' + n] || 0, orders: [] });
    if (o && l.orders.indexOf(o) === -1) l.orders.push(o);
  };
  read_('ExtOrderItems').rows.forEach(function (x) { const o = open[str_(x.OrderID)], id = str_(x.RequestID); if (o && live[id]) line(id, str_(x.ItemName), o); });
  read_('RequestItems').rows.forEach(function (x) { const id = str_(x.RequestID); if (live[id] && str_(x.ItemStatus) === ST.VENDOR_WAIT) line(id, str_(x.ItemName), null); });
  Object.keys(live).forEach(function (id) {
    if (live[id].status === ST.VENDOR_WAIT && !w[id]) (names[id] || []).forEach(function (n) { line(id, n, null); }); // الطلب كله «بانتظار المندوب»
    if (!w[id]) return;
    const lines = Object.keys(w[id]).map(function (n) {
      const l = w[id][n], o = l.orders;
      return { item: n, remaining: l.remaining, sent: l.sent, target: l.target, orders: showSupplier ? o.map(function (x) { return x.id; }) : [],
        supplier: showSupplier ? o.map(function (x) { return x.supplier; }).filter(String).join('، ') : '', expected: o.map(function (x) { return x.expected; }).filter(String).sort()[0] || '' };
    });
    const os = []; lines.forEach(function (l) { l.orders.forEach(function (x) { if (os.indexOf(x) === -1) os.push(x); }); });
    live[id].extWait = { items: lines.map(function (l) { return l.item; }), lines: lines, orders: os,
      suppliers: showSupplier ? lines.map(function (l) { return l.supplier; }).filter(String).filter(function (v, i, a) { return a.indexOf(v) === i; }) : [],
      expected: lines.map(function (l) { return l.expected; }).filter(String).sort()[0] || '' };
  });
}
function getMyRequests_(user, opts) { return withStageNow_(queryRequests_(withArchive_({ nurse: user.name }, opts))); }
/** عدّاد المرحلة الجارية لكل طلب مفتوح (من المسؤول، والموعد) */
function withStageNow_(list) {
  try { const R = orderRules_(), now = Date.now(); list.forEach(function (r) { const x = stageNow_(r, R, now); if (x) r.stageNow = x; }); } catch (e) { /* اختياري */ }
  return list;
}
function getDoctorRequests_(user, opts) {
  // مدير الفرع: طلبات الهاوس كيبر التي يعتمدها هو (في فرعه)
  if (user.screen === 'branch') return queryRequests_(withArchive_({}, opts)).filter(function (r) { return r.approver === 'branch' && branchManagers_(r.branch).indexOf(user.name) !== -1; });
  return withStageNow_(queryRequests_(withArchive_({ doctorUser: user }, opts)));
}


function requestDupKey_(nurse, clinic, branch, doctor, type, items) {
  const sig = [nurse, clinic, branch, doctor, type].concat(items.map(function (i) { return i.name + ':' + i.qty; })).join('|');
  return 'dup:' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, sig, Utilities.Charset.UTF_8));
}

function createRequest_(user, payload) {
  payload = payload || {};
  const forLab = user.screen === 'lab';
  if (user.hk) {
    // الهاوس كيبر: تطلب لفرع (فرعها المحدد، أو تختار الفرع إن لم يُحدَّد لها) — بلا عيادة ولا طبيب ولا أثر رجعي
    if (str_(payload.doctor) || str_(payload.backdate)) throw new Error('ERR_FORBIDDEN');
    // الطلب يُسجَّل باسم الدور (هاوس كيبر / مسؤول التعقيم / مسؤول الأشعة) مكان العيادة — يظهر كذلك في التقارير
    payload = Object.assign({}, payload, { clinic: str_(user.role) || HK_PLACE_, branch: user.hkBranch || str_(payload.branch) });
  }
  const doctor = forLab ? '' : str_(payload.doctor);
  const type = str_(payload.type);
  // الطلب الاعتيادي مبني على طبيب (والعيادة اختيارية وتُستنتج منه)؛
  // «مستهلكات العيادة» فقط تكون بلا طبيب والعيادة فيها إلزامية
  const clinicOnly = !doctor;
  let clinic = forLab ? LAB_SUPPLY_ : str_(payload.clinic);
  if (clinicOnly && !clinic) throw new Error('ERR_REQUIRED');
  if (REQUEST_TYPES.indexOf(type) === -1) throw new Error('ERR_BAD_TYPE');
  const mine = userClinics_(user);
  let device = false;
  if (clinic && !forLab && !user.hk) {
    // مستهلكات العيادة للمناطق المشتركة (التعقيم / غرفة الفرز / أجهزة الجلدية) وعيادات الأسنان في أي فرع؛ طلب الطبيب يبقى ضمن عيادات الممرضة
    const cRows = getClinics_().filter(function (c) { return c.name === clinic; });
    // غرفة جهاز: «مستهلكات عيادة» فقط (بلا طبيب) — واعتمادها لمدير الفرع
    device = cRows.some(isDeviceRoom_);
    if (device && !clinicOnly) throw new Error('ERR_DEVICE_NO_DOCTOR');
    // الممرضة المحددة مع الطبيب (من سجله) تطلب له في أي عيادة من عياداته، ولو لم تكن من عياداتها
    const forMyDoctor = !clinicOnly && str_(payload.doctor) && nurseDoctors_(user.name).indexOf(str_(payload.doctor)) !== -1 && (function () {
      const dr = read_('Doctors').rows.filter(function (r) { return str_(r.DoctorName) === str_(payload.doctor); })[0];
      const dClinics = dr ? str_(dr.Clinic).split(/[,،]/).map(str_) : [], db = doctorBranches_(payload.doctor);
      return dClinics.indexOf(clinic) !== -1 || (db.explicit && cRows.some(function (c) { return db.list.indexOf(c.branch) !== -1; }));
    })();
    if (!clinicOnly && !forMyDoctor && mine.length && mine.indexOf(clinic) === -1) throw new Error('ERR_FORBIDDEN');
    if (!cRows.length) throw new Error('ERR_BAD_CLINIC');
    if (clinicOnly && !cRows.some(clinicConsumablesOk_)) throw new Error('ERR_CLINIC_SHARED_ONLY');
  }
  if (!clinicOnly) {
    // الطبيب غير مرتبط بعيادة ثابتة: يُقبل أي طبيب في القائمة، والعيادة المختارة هي مكان الاستهلاك
    if (!allDoctors_().some(function (d) { return d.name === doctor; })) throw new Error('ERR_BAD_DOCTOR');
    if (!clinic) clinic = doctorClinic_(user, doctor);
  }
  // الفرع الذي ستُرسل له الطلبية: يختاره المستخدم، والافتراضي فرع العيادة
  const branches = getBranches_();
  const branch = forLab ? (str_(payload.branch) || userBranch_(user) || branches[0] || '')
    : user.hk ? str_(payload.branch) : str_(payload.branch) || (clinic ? clinicBranch_(clinic) : '');
  if (branches.length && branches.indexOf(branch) === -1) throw new Error(branch ? 'ERR_BAD_BRANCH' : 'ERR_BRANCH_REQUIRED');

  // دمج الأصناف المكررة + التحقق من الكميات
  const merged = {};
  const order = [];
  (payload.items || []).forEach(function (it) {
    const name = clean_(it && it.name, 200);
    const qty = Math.floor(Number(it && it.qty));
    if (!name) return;
    if (!(qty >= 1)) throw new Error('ERR_QTY_MIN1'); // لا يُقبل طلب صفر (أقل كمية 1)
    if (!(qty <= 100000)) throw new Error('ERR_BAD_QTY');
    const key = name.toLowerCase();
    if (!merged[key]) { merged[key] = { name: name, qty: 0, free: !!(it && it.free), type: str_(it && it.type) }; order.push(key); }
    merged[key].qty += qty;
  });
  const items = order.map(function (k) { return merged[k]; });
  if (!items.length) throw new Error('ERR_NO_ITEMS');
  // الطلب من الكتالوج فقط — لا أصناف بأسماء حرة (يُعتمد اسم الكتالوج بحروفه)
  const catalogMaps = function () {
    const catalog = {}, catDept = {}, exempt = {};
    getCatalog_(false).forEach(function (c) {
      catalog[c.name.toLowerCase()] = c.name; catDept[c.name.toLowerCase()] = c.dept || '';
      if (c.exempt) exempt[c.name] = true;
      (c.aliases || []).forEach(function (a) { catalog[a.toLowerCase()] = c.name; catDept[a.toLowerCase()] = c.dept || ''; }); // الاسم الذي تعرفه الممرضة ← اسم التموين
    });
    return { catalog: catalog, catDept: catDept, exempt: exempt };
  };
  let maps = catalogMaps();
  // قسم الطلب من عيادته: طلب الأسنان لا يقبل مستهلكات الجلدية والعكس (المشترك مسموح للقسمين)
  const dept = forLab ? userDept_(user) : clinic ? clinicDept_(clinic) : '';
  // الصنف الحر: تكتبه الممرضة إذا ما وجدته في القائمة، ويُضاف للكتالوج بنوعه وقسم عيادتها
  const freeNew = items.filter(function (it) { return it.free && !maps.catalog[it.name.toLowerCase()]; });
  if (freeNew.length) {
    if (forLab || user.screen !== 'nurse') throw new Error('ERR_FREE_ITEM_FORBIDDEN');
    if (orderRules_().freeLocked) throw new Error('ERR_FREE_ITEMS_LOCKED'); // أقفله التموين/الإدارة من «قواعد الطلبات»
    if (freeNew.length > FREE_ITEMS_MAX_) throw new Error('ERR_FREE_ITEMS_MAX');
    freeNew.forEach(function (it) {
      if (it.name.length < 2) throw new Error('ERR_FREE_ITEM_NAME');
      if (ITEM_TYPES_.indexOf(it.type) === -1) throw new Error('ERR_FREE_ITEM_TYPE:' + it.name);
    });
    const at = new Date();
    freeNew.forEach(function (it) { append_('ItemsCatalog', { ItemName: it.name, Category: FREE_CATEGORY_, Department: dept, ItemType: it.type, FreeStatus: FREE_ST.PENDING, FreeBy: user.name, FreeAt: at }); });
    resetMemo_();
    maps = catalogMaps();
  }
  const catalog = maps.catalog, catDept = maps.catDept;
  items.forEach(function (it) {
    const canon = catalog[it.name.toLowerCase()];
    if (!canon) throw new Error('ERR_UNKNOWN_ITEM');
    const d = catDept[it.name.toLowerCase()];
    if (dept && d && d !== dept) throw new Error('ERR_ITEM_DEPT:' + canon);
    it.name = canon;
  });
  if (items.length > 200) throw new Error('ERR_TOO_MANY_ITEMS');
  checkItemMinQty_(items);
  const replaces = forLab || user.hk || str_(payload.backdate) ? [] : checkAssetStandard_(user, clinic, items);
  if (str_(payload.backdate) && !forLab) return createBackdated_(user, payload, { clinic: clinic, branch: branch, doctor: doctor, type: type, dept: dept, items: items });
  // الطبيب المحدد بفروع: لا يُطلب له في فرع لا يعمل به
  if (doctor) { const db = doctorBranches_(doctor); if (db.explicit && db.list.indexOf(branch) === -1) throw new Error('ERR_DOCTOR_BRANCH:' + db.list.join('، ')); }
  // «مستهلك مستثنى»: يُطلب كطارئ أكثر من مرة — لا يُحسب من عدد أصناف الطارئ، والطارئ اللي كل أصنافه مستثناة لا يُحسب من حد الطوارئ
  const counted = type === 'طارئ' ? items.filter(function (it) { return !maps.exempt[it.name]; }).length : items.length;
  const exemptReq = type === 'طارئ' && !counted;
  if (!exemptReq) checkOrderRules_(user, type, counted, orderTarget_(doctor, clinic), branch);
  if (type === 'شهري') checkItemMonthLimits_(doctor, items); // حد الصنف الشهري لكل طبيب (من «تعديل الصنف»)
  const rules = getOrderRules_(user, orderTarget_(doctor, clinic), branch); // المتبقي بعد هذا الطلب يرجع للواجهة (تحديث فوري للتنبيه)

  // منع الإرسال المزدوج لنفس الطلب خلال دقيقتين
  const dupKey = requestDupKey_(user.name, clinic, branch, doctor, type, items);
  const cache = CacheService.getScriptCache();

  // الطبيب الذي له حساب يراجع الطلب أولاً؛ غير ذلك يذهب للتموين مباشرة
  // اعتماد مدير الفرع أُلغي: طلبات الهاوس كيبر وغرف الأجهزة ومستهلكات العيادة تذهب للتموين مباشرة
  // مسار الطلب من «مسارات الطلبات»: من يعتمد (الطبيب / مدير الفرع / بدون)، ويُحفظ على الطلب
  const flowKind = forLab ? 'lab' : user.hk ? 'hk' : clinicOnly ? 'clinic' : 'doctor';
  const flow = Object.assign({ kind: flowKind }, flowSettings_()[flowKind]);
  const branchApproval = flow.approval === 'branch' && branchManagers_(branch || clinicBranch_(clinic)).length > 0;
  const needsReview = flow.approval === 'doctor' ? !clinicOnly && doctorHasAccount_(doctor) : branchApproval;
  // مفتاح المسودة من الجهاز: إعادة إرسال نفس المسودة بعد انقطاع الاتصال لا تنشئ طلباً مكرراً أبداً
  const clientKey = /^[A-Za-z0-9-]{8,64}$/.test(str_(payload.clientKey)) ? str_(payload.clientKey) : '';
  // بدون قفل الكتابة العام: رقم الطلب يُحجز بقفل قصير (أجزاء من الثانية)، والكتابة إلحاق ذري (appendRow)
  // لا يتعارض مع كتابات الآخرين — فلا ينتظر رفعُ الطلب التموينَ ولا يطلع «الخادم مشغول» وقت الذروة (15–20 من الشهر)
  if (clientKey) {
    const same = requestRows_().filter(function (r) { return str_(r.ClientKey) === clientKey && str_(r.Nurse) === user.name; })[0];
    if (same) return { duplicate: true, id: str_(same.RequestID) };
  }
  const ckKey = clientKey ? 'ck:' + user.name + ':' + clientKey : '';
  const res = reserveId_('REQ-', function (prefix) { return maxSeq_(freshTable_('Requests').rows, 'RequestID', prefix); }, function () {
    const prev = cache.get(dupKey) || (ckKey && cache.get(ckKey));
    if (prev) return prev;
    return null;
  });
  if (res.duplicate) return res;
  const id = res.id;
  cache.put(dupKey, id, DUP_WINDOW_SECONDS);
  if (ckKey) cache.put(ckKey, id, 21600);
  try {
    const now = new Date();
    append_('Requests', {
      RequestID: id, Date: now, Clinic: clinic, Branch: branch, Doctor: doctor, Nurse: user.name,
      Type: type, Status: needsReview ? ST.REVIEW : ST.NEW, SubmittedAt: now, ReviewAt: needsReview ? now : '', ClientKey: clientKey, Department: dept,
      Approver: branchApproval ? BRANCH_APPROVER_ : '', Exempt: exemptReq ? 'نعم' : '', Flow: JSON.stringify(flow)
    });
    items.forEach(function (it) { append_('RequestItems', { RequestID: id, ItemName: it.name, RequestedQty: it.qty }); });
  } catch (e) {
    // فشل الكتابة: نفك الحجز حتى تنجح إعادة الإرسال بنفس المسودة
    cache.remove(dupKey); if (ckKey) cache.remove(ckKey);
    throw e;
  }
  logAction_(id, 'إنشاء طلب (' + type + ')', user.name);
  if (replaces.length) {
    const msg = '🔁 تعويض عهدة: ' + replaces.map(function (r) { return r.item + ' عن البلاغ ' + r.ticket + ' (' + r.status + (r.serial ? ' #' + r.serial : '') + ')'; }).join(' · ');
    append_('Comments', { Timestamp: new Date(), RequestID: id, Author: user.name, Role: user.role, Message: msg });
    logAction_(id, msg, user.name);
  }

  const lite = { id: id, clinic: clinic, branch: branch, doctor: doctor, nurse: user.name, type: type, department: dept };
  if (needsReview && branchApproval) {
    branchManagers_(branch).forEach(function (m) {
      nk_('approval'); notifyUser_(m, (type === 'طارئ' ? '🚨 طلب طارئ بانتظار اعتمادك - ' : 'طلب بانتظار اعتمادك - ') + id + ' · Awaiting your approval', approvalMail_(lite, items, { branch: true }));
    });
  } else if (needsReview) {
    nk_('approval'); notifyUser_(doctorAccounts_()[doctor], (type === 'طارئ' ? '🚨 طلب طارئ بانتظار مراجعتك - ' : 'طلب جديد بانتظار مراجعتك - ') + id + ' · Awaiting your approval', approvalMail_(lite, items));
    // الطارئ: التموين يعلم مبكراً (للاستعداد) رغم انتظار الاعتماد
    nk_('proc_new'); if (type === 'طارئ') notifyProcurement_(dept, '🚨 طلب طارئ (بانتظار اعتماد الطبيب) - ' + id + ' · Emergency awaiting doctor', procNewMail_(lite, items, 'waiting'));
  } else {
    nk_('proc_new'); notifyProcurement_(dept, (type === 'طارئ' ? '🚨 طلب طارئ - ' : 'طلب مستلزمات جديد - ') + id + (type === 'طارئ' ? ' · New emergency request' : ' · New supplies request'),
      procNewMail_(lite, items, forLab ? 'lab' : clinicOnly ? 'clinic' : 'noacc'));
  }
  const k = type === 'طارئ' ? 'emergency' : 'monthly';
  if (rules.used) { rules.used[k]++; if (rules.left[k] !== null) rules.left[k] = Math.max(0, rules.left[k] - 1); }
  return { id: id, duplicate: false, rules: rules };
}

/** طلب سابق بأثر رجعي: يُسجَّل مستلَماً بتاريخه (بلا اعتماد ولا إشعارات) ويُعلَّم Backdated */
function isBackdated_(r) { return r.Backdated === true || /^(true|نعم|1)$/i.test(str_(r.Backdated)); }
function createBackdated_(user, payload, o) {
  if (user.screen !== 'nurse' || !backdateUntil_()) throw new Error('ERR_BACKDATE_CLOSED');
  const day = str_(payload.backdate).slice(0, 10);
  const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day + 'T12:00:00+03:00') : null;
  if (!at || isNaN(at.getTime()) || day >= riyadh_(Date.now()) || Date.now() - at.getTime() > BACKDATE_MAX_DAYS_ * 864e5) throw new Error('ERR_BACKDATE_DATE');
  const clientKey = /^[A-Za-z0-9-]{8,64}$/.test(str_(payload.clientKey)) ? str_(payload.clientKey) : '';
  if (clientKey) {
    const same = requestRows_().filter(function (r) { return str_(r.ClientKey) === clientKey && str_(r.Nurse) === user.name; })[0];
    if (same) return { duplicate: true, id: str_(same.RequestID) };
  }
  const id = reserveId_('REQ-', function (prefix) { return maxSeq_(freshTable_('Requests').rows, 'RequestID', prefix); }, function () { return null; }).id;
  append_('Requests', {
    RequestID: id, Date: at, Clinic: o.clinic, Branch: o.branch, Doctor: o.doctor, Nurse: user.name, Type: o.type, Status: ST.RECEIVED,
    SubmittedAt: at, ApprovedAt: at, SentAt: at, ReceivedAt: at, ReceiverName: user.name, ClientKey: clientKey, Department: o.dept, Backdated: true
  });
  const bdPrices = receivePrices_();
  o.items.forEach(function (it) {
    append_('RequestItems', stampPrice_({ ItemName: it.name }, { RequestID: id, ItemName: it.name, RequestedQty: it.qty, ApprovedQty: it.qty, ReceivedQty: it.qty, DispatchedAt: at, DispatchBatch: 1 }, bdPrices));
  });
  logAction_(id, 'إدخال طلب سابق بأثر رجعي (' + day + ')', user.name);
  return { id: id, duplicate: false, backdated: true };
}

function itemsOf_(requestId) {
  requestId = str_(requestId);
  return read_('RequestItems').rows.filter(function (r) { return str_(r.RequestID) === requestId; });
}

function mapItem_(r, batches) {
  return {
    returnId: str_(r.ReturnID), originalBatch: Number(r.OriginalBatch) || 0,
    item: str_(r.ItemName), requestedQty: r.RequestedQty, approvedQty: r.ApprovedQty,
    receivedQty: r.ReceivedQty, dispatchedAt: r.DispatchedAt,
    itemStatus: str_(r.ItemStatus), itemStatusAt: r.ItemStatusAt,
    substituteOf: str_(r.SubstituteOf), subStatus: str_(r.SubStatus), subNote: str_(r.SubNote),
    rejected: !!r.RejectAt, rejectNote: str_(r.RejectNote), rejectBy: str_(r.RejectBy), rejectAt: r.RejectAt || '', linkedRequest: str_(r.LinkedRequest),
    batch: batches ? batches.of(r) : (Number(r.DispatchBatch) || 0)
  };
}

/** استلامات الشحنات: { requestId: { batch: row } } */
function receiptsIndex_() {
  if (MEMO_.rcpt) return MEMO_.rcpt;
  const out = {};
  read_('Shipments').rows.forEach(function (r) {
    const id = str_(r.RequestID), b = Number(r.Batch) || 0;
    if (id && b) (out[id] = out[id] || {})[b] = r;
  });
  MEMO_.rcpt = out;
  return out;
}

/**
 * حالة شحنات الطلب: الأصناف مجمّعة حسب رقم الشحنة + حالة استلام وتوقيع كل شحنة.
 * طلب قديم «مرسل/مستلم» بأصناف بلا تاريخ إرسال يُعامل كشحنة واحدة، والمستلم قديماً يُعد كل شحناته مستلمة.
 */
/** الكمية المستهدفة للصنف = المعتمدة إن حُددت وإلا المطلوبة */
/** الكمية المستلمة فعلاً (بعد توقيع الممرضة، والمرفوض عند الاستلام = 0) — أساس القيمة في التقارير وحسبة الطبيب */
function receivedQty_(r) {
  if (r.ReceivedQty === '' || r.ReceivedQty === null || r.ReceivedQty === undefined) return 0;
  return Math.max(0, grossReceivedQty_(r) - returnedQty_(r));
}
function targetQty_(r) {
  const ss = str_(r.SubStatus);
  if (ss === SUB_ST.PENDING || ss === SUB_ST.NO) return 0; // بديل لم يوافق عليه الطبيب (أو رفضه) لا يُرسل
  const a = num_(r.ApprovedQty);
  const q = isNaN(a) ? num_(r.RequestedQty) : a; // تاريخ/نص في خلية الكمية لا يتحول لرقم ضخم
  return Math.max(0, Math.min(100000, isNaN(q) ? 0 : Math.floor(q)));
}

/** أسطر الشحنات لكل الطلبات: { requestId: [rows] } */
function shipItemsIndex_() {
  if (MEMO_.sitems) return MEMO_.sitems;
  const out = {};
  read_('ShipmentItems').rows.forEach(function (r) {
    const id = str_(r.RequestID);
    if (id && Number(r.Batch) > 0) (out[id] = out[id] || []).push(r);
  });
  MEMO_.sitems = out;
  return out;
}

/**
 * حالة إرسال الطلب على مستوى الكمية:
 *  - لكل صنف: المستهدف، المُرسل حتى الآن، المتبقي، وأجزاؤه في كل شحنة.
 *  - لكل شحنة: أصنافها بكمياتها، وحالة استلامها وتوقيعها.
 * الأصناف القديمة (قبل تبويب ShipmentItems) تُعد مُرسلة بكامل كميتها في شحنتها،
 * والطلب القديم «مرسل/مستلم» بلا بيانات إرسال يُعامل كشحنة واحدة.
 */
function shipState_(req, rows) {
  const b = batchesOf_(rows);
  const si = shipItemsIndex_()[req.id] || [];
  const whole = req.status === ST.SENT || req.status === ST.RECEIVED;
  const rec = receiptsIndex_()[req.id] || {};
  const byItem = {};
  si.forEach(function (r) { (byItem[str_(r.ItemName)] = byItem[str_(r.ItemName)] || []).push(r); });
  let maxBatch = b.count;
  si.forEach(function (r) { maxBatch = Math.max(maxBatch, Number(r.Batch) || 0); });
  let extra = 0;
  const groups = {};
  // صنف حلّ محله بديل معتمد: لا يُرسل منه أكثر مما أُرسل فعلاً (حتى لو تغيّرت كميته المعتمدة لاحقاً) — لا يتكرر مع بديله
  const replaced = {};
  rows.forEach(function (r) { if (str_(r.SubstituteOf) && !str_(r.ReturnID) && str_(r.SubStatus) === SUB_ST.OK) replaced[str_(r.SubstituteOf)] = true; });
  const items = rows.map(function (r) {
    const it = mapItem_(r, b);
    let target = targetQty_(r);
    const parts = [];
    const mine = byItem[it.item] || [];
    if (mine.length) {
      mine.forEach(function (x) {
        parts.push({ batch: Number(x.Batch), qty: Number(x.Qty) || 0, at: x.DispatchedAt, by: str_(x.DispatchedBy), receivedQty: x.ReceivedQty, short: Math.max(0, Number(x.ShortQty) || 0), followOf: Number(x.FollowOf) || 0 });
      });
    } else {
      let n = it.batch, at = it.dispatchedAt;
      if (!n && whole && target > 0 && !str_(r.ReturnID)) { n = extra || (extra = maxBatch + 1); at = req.sentAt; }
      if (n) parts.push({ batch: n, qty: target, at: at, receivedQty: r.ReceivedQty, legacy: true });
    }
    parts.sort(function (x, y) { return x.batch - y.batch; });
    // أصناف رفضتها الممرضة عند الاستلام (غير مطابق / غير مرغوب) مع السبب والصورة
    it.rcvRejects = mine.filter(function (x) { return str_(x.RejectReason); })
      .map(function (x) { return { batch: Number(x.Batch), reason: str_(x.RejectReason), photo: str_(x.RejectPhoto), qty: Number(x.Qty) || 0 }; }).concat(read_('RequestReturns').rows.filter(function (r) { return str_(r.RequestID) === req.id && str_(r.ItemName) === it.item && str_(r.Kind) === 'reject' && str_(r.Source) !== 'undispatched' && str_(r.Status) === 'received'; }).map(function (r) { return { batch: Number(r.Batch) || 0, reason: str_(r.Reason), photo: str_(r.Photo), qty: Number(r.Qty), approvedBy: str_(r.ReceivedBy) }; }));
    if (replaced[it.item] && !str_(r.SubstituteOf)) {
      target = Math.min(target, parts.reduce(function (a, p) { return a + (p.legacy ? 0 : p.qty); }, 0));
      it.replaced = true;
    }
    let sent = 0;
    it.shortFrom = parts.filter(function (p) { return p.short > 0; }).map(function (p) { return { batch: p.batch, qty: p.short }; });
    parts.forEach(function (p) {
      sent += p.qty - Math.min(p.qty, p.short || 0);
      const g = groups[p.batch] || (groups[p.batch] = { batch: p.batch, sentAt: p.at, items: [] });
      if (!g.sentAt || (p.at && toMs_(p.at) < toMs_(g.sentAt))) g.sentAt = p.at;
      if (p.by && !g.sentBy) g.sentBy = p.by;
      g.items.push({
        item: it.item, returnId: it.returnId, originalBatch: it.originalBatch, substituteOf: it.substituteOf, qty: p.qty, target: target, requestedQty: it.requestedQty, approvedQty: it.approvedQty,
        receivedQty: p.receivedQty === undefined || p.receivedQty === null ? '' : p.receivedQty, short: p.short || 0, followOf: p.followOf || 0
      });
    });
    it.target = target;
    it.sentQty = sent;
    it.remainingQty = Math.max(0, target - sent);
    it.done = it.remainingQty === 0;
    it.partial = sent > 0 && it.remainingQty > 0;
    it.parts = parts.map(function (p) { return { batch: p.batch, qty: p.qty }; });
    it.batch = parts.length ? parts[parts.length - 1].batch : 0;
    it.dispatchedAt = parts.length ? parts[parts.length - 1].at : '';
    return it;
  });
  const ships = Object.keys(groups).map(Number).sort(function (x, y) { return x - y; }).map(function (n) {
    const g = groups[n], x = rec[n], legacy = !x && req.status === ST.RECEIVED;
    g.received = !!x || legacy;
    g.receivedAt = x ? x.ReceivedAt : (legacy ? req.receivedAt : '');
    g.receiver = x ? str_(x.ReceiverName) : (legacy ? req.receiver : '');
    g.signatureUrl = x ? str_(x.SignatureURL) : (legacy ? req.signature : '');
    g.receiptUrl = x ? str_(x.ReceiptURL) : (legacy ? req.receiptUrl : '');
    g.units = g.items.reduce(function (a, i) { return a + i.qty; }, 0);
    // حالة التوصيل للعرض فقط (لا تحتاجها عمليات الكتابة داخل القفل)
    g.delivered = CACHED_READS_ ? deliveriesIndex_()[req.id + '#' + n] || null : null;
    return g;
  });
  const sum = function (f) { return items.reduce(function (a, i) { return a + f(i); }, 0); };
  return {
    items: items, ships: ships, total: rows.length,
    dispatched: items.filter(function (i) { return i.done && i.sentQty > 0; }).length,
    partialItems: items.filter(function (i) { return i.partial; }).length,
    totalQty: sum(function (i) { return i.target; }),
    sentQty: sum(function (i) { return Math.min(i.sentQty, i.target); }),
    remainingQty: sum(function (i) { return i.remainingQty; }),
    remaining: items.filter(function (i) { return i.remainingQty > 0; })
      .map(function (i) { const o = { item: i.item, qty: i.remainingQty, sent: i.sentQty, target: i.target }; if ((i.shortFrom || []).length) o.shortFrom = i.shortFrom; return o; }),
    maxBatch: Math.max(maxBatch, ships.length ? ships[ships.length - 1].batch : 0),
    pending: ships.filter(function (g) { return !g.received; }).length,
    allDispatched: rows.length > 0 && items.every(function (i) { return i.done; }) && ships.length > 0
  };
}

/**
 * يسجّل شحنة جديدة: lines = [{ name, qty }] (الكمية لا تتجاوز المتبقي).
 * يُحدّث تاريخ اكتمال الصنف في RequestItems عند إرسال كامل كميته.
 */
function writeShipment_(req, rows, st, lines, user, now, boxPick) {
  if (read_('RequestReturns').rows.some(function (r) { return str_(r.RequestID) === str_(req.id) && str_(r.Status) === 'pending' && str_(r.Source) === 'undispatched' && lines.some(function (l) { return l.name === str_(r.ItemName); }); })) throw new Error('ERR_RETURN_LOCKED');
  const batch = st.maxBatch + 1;
  const sh = sheet_('ShipmentItems');
  const vals = [headerRow_(sh)];
  ensureHeaders_(sh, vals, SCHEMA.ShipmentItems);
  const headers = vals[0];
  const lab = autoReceipt_(req); // مسار «استلام تلقائي عند الإرسال»: يُستلم يداً بيد لحظة الإرسال
  const block = lines.map(function (l) {
    const o = { RequestID: req.id, Batch: batch, ItemName: l.name, Qty: l.qty, DispatchedAt: now, DispatchedBy: user.name };
    if (lab) o.ReceivedQty = l.qty;
    const sit = st.items.filter(function (i) { return i.item === l.name; })[0];
    if (sit && sit.shortFrom && sit.shortFrom.length) o.FollowOf = sit.shortFrom[sit.shortFrom.length - 1].batch; // «ناقص — تابع للشحنة N»
    return headers.map(function (h) { return h in o ? o[h] : ''; });
  });
  if (block.length) sh.getRange(sh.getLastRow() + 1, 1, block.length, headers.length).setValues(block);
  markDirty_('ShipmentItems');
  delete MEMO_.sitems;
  const byName = {};
  st.items.forEach(function (i) { byName[i.item] = i; });
  const ri = tableWithCols_('RequestItems'), rcvPrices = receivePrices_();
  setMany_(ri, rows.filter(function (r) {
    const i = byName[str_(r.ItemName)];
    const l = lines.filter(function (x) { return x.name === str_(r.ItemName); })[0];
    return i && l && l.qty >= i.remainingQty;
  }).map(function (r) { return { row: r, obj: { DispatchedAt: now, DispatchBatch: batch } }; }));
  if (lab) {
    append_('Shipments', { RequestID: req.id, Batch: batch, ReceivedAt: now, ReceiverName: req.nurse, ReceivedBy: user.name });
    delete MEMO_.rcpt;
    const got = {};
    lines.forEach(function (l) { got[l.name] = l.qty; });
    setMany_(ri, rows.filter(function (r) { return str_(r.ItemName) in got; }).map(function (r) {
      return { row: r, obj: stampPrice_(r, { ReceivedQty: (Number(r.ReceivedQty) || 0) + got[str_(r.ItemName)] }, rcvPrices) };
    }));
    logAction_(req.id, 'تسليم الشحنة ' + batch + ' مباشرة (بدون بوكس أو توقيع)', user.name);
    return batch;
  }
  if (directDelivery_(req)) { logAction_(req.id, 'الشحنة ' + batch + ' جاهزة للتسليم مباشرة (بدون بوكس) — بانتظار توقيع المستلم', user.name); return batch; }
  try { loadBox_(req, batch, user, now, boxPick); } catch (e) { console.error('loadBox_', e); } // التتبع لا يمنع الإرسال أبداً
  return batch;
}

/** أصناف الطلب مع رقم الشحنة لكل صنف */
function mappedItems_(requestId) {
  const rows = itemsOf_(requestId);
  const b = batchesOf_(rows);
  return rows.map(function (r) { return mapItem_(r, b); });
}

function guardSee_(user, requestId) {
  const f = findRequest_(requestId);
  const req = mapRequest_(f.row);
  if (!canSee_(user, req)) throw new Error('ERR_FORBIDDEN');
  return { f: f, req: req };
}

function getRequestItemsApi_(user, requestId) {
  guardSee_(user, requestId);
  return mappedItems_(requestId);
}

function getRequestItemsFull_(user, requestId) {
  const req = mapRequest_(findRequest_(requestId).row);
  const st = shipState_(req, itemsOf_(requestId));
  const dispatchStatus = {};
  st.items.forEach(function (it) { if (it.done && it.sentQty > 0) dispatchStatus[it.item] = true; });
  const notes = {};
  itemNotes_(requestId).forEach(function (n) { notes[n.item] = (notes[n.item] || 0) + 1; });
  // الطلبية الخارجية لكل صنف (المورّد والموعد المتوقع): داخلية للتموين والأدمن فقط — لا تصل للطبيب أو التمريض أو الفروع
  if (user.screen === 'procurement' || user.screen === 'admin') {
    const ext = itemExtOrders_(requestId);
    st.items.forEach(function (it) { if (ext[it.item]) it.ext = ext[it.item]; });
  }
  return { items: st.items, shipments: st.ships, dispatchStatus: dispatchStatus, noteCounts: notes, request: req };
}
/** آخر طلبية خارجية (غير ملغاة) لكل صنف في الطلب: { اسم الصنف: { order, supplier, status, expected, arrivedAt, late, lateDays } } */
function itemExtOrders_(requestId) {
  const want = {};
  read_('ExtOrderItems').rows.forEach(function (r) { if (str_(r.RequestID) === str_(requestId) && str_(r.OrderID)) (want[str_(r.OrderID)] = want[str_(r.OrderID)] || []).push(str_(r.ItemName)); });
  const ids = Object.keys(want); if (!ids.length) return {};
  const today = riyadh_(Date.now()), out = {};
  read_('ExtOrders').rows.filter(function (r) { return want[str_(r.OrderID)] && str_(r.Status) !== EO_ST.CANCELLED && str_(r.Status) !== EO_ST.DRAFT; })
    .map(function (r) { return mapExtOrder_(r, {}, today); })
    .sort(function (a, b) { return toMs_(a.createdAt) - toMs_(b.createdAt); })
    .forEach(function (o) {
      want[o.id].forEach(function (name) {
        out[name] = { order: o.id, supplier: o.supplier, status: o.status, arrived: o.status === EO_ST.ARRIVED, expected: o.expected, arrivedAt: o.arrivedAt || '', sentAt: o.sentAt || '', late: o.late, lateDays: o.lateDays };
      });
    });
  return out;
}

/**
 * تصدير Excel من صفحة التموين: أصناف الطلبات المحددة (ids من الفلاتر الحالية) بقراءة واحدة للتبويب.
 * يعيد { requestId: [{ item, requestedQty, approvedQty, sentQty }] } — بيانات الطلب نفسها موجودة عند الواجهة
 */
function exportRequestItems_(user, ids) {
  ids = (Array.isArray(ids) ? ids : []).slice(0, 5000).map(str_);
  const byReq = itemsByRequest_();
  const out = {};
  ids.forEach(function (id) {
    const rows = byReq[id];
    if (!rows) return;
    const si = shipItemsIndex_()[id] || [];
    const sent = {};
    si.forEach(function (x) { sent[str_(x.ItemName)] = (sent[str_(x.ItemName)] || 0) + (Number(x.Qty) || 0); });
    out[id] = rows.map(function (r) {
      const it = str_(r.ItemName), a = num_(r.ApprovedQty), q = num_(r.RequestedQty);
      return {
        item: it, requestedQty: isNaN(q) ? '' : q, approvedQty: isNaN(a) ? '' : a,
        sentQty: si.length ? (sent[it] || 0) : (r.DispatchedAt ? targetQty_(r) : 0),
        substituteOf: str_(r.SubstituteOf), subStatus: str_(r.SubStatus)
      };
    });
  });
  return out;
}

/**
 * مستهلك بديل: بعد اعتماد الطبيب، إن لم يتوفر صنف يقترح التموين بديلاً من الكتالوج.
 * البديل سطر جديد في RequestItems (SubstituteOf = الصنف الأصلي) لا يُرسل حتى يوافق الطبيب.
 * الطبيب بدون حساب في النظام (أو مستهلكات عيادة): يُعتمد البديل مباشرة.
 * payload = { requestId, item, substitute, qty?, note? }
 */
function proposeSubstitute_(user, payload) {
  payload = payload || {};
  if (payload.returnId) return proposeClaimSubstitute_(user, payload);
  const requestId = str_(payload.requestId), item = str_(payload.item), wanted = str_(payload.substitute);
  if (!requestId || !item || !wanted) throw new Error('ERR_REQUIRED');
  const cat = {};
  getCatalog_(false).forEach(function (c) { cat[c.name.toLowerCase()] = c.name; });
  const sub = cat[wanted.toLowerCase()];
  if (!sub) throw new Error('ERR_UNKNOWN_ITEM');
  if (sub.toLowerCase() === item.toLowerCase()) throw new Error('ERR_SUB_SAME');
  const note = clean_(payload.note, 300);
  let res;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    if (DISPATCHABLE.indexOf(str_(f.row.Status)) === -1 || !cleared_(f.row)) throw new Error('ERR_NEEDS_APPROVAL');
    const req = mapRequest_(f.row);
    const t = read_('RequestItems');
    const rows = t.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const live = rows.filter(function (r) { return str_(r.SubStatus) !== SUB_ST.NO; });
    const origRow = live.filter(function (r) { return str_(r.ItemName) === item; })[0];
    if (!origRow) throw new Error('ERR_NOT_FOUND');
    if (str_(origRow.SubStatus) === SUB_ST.PENDING) throw new Error('ERR_SUB_PENDING');
    if (rows.some(function (r) { return str_(r.SubstituteOf) === item && str_(r.SubStatus) === SUB_ST.PENDING; })) throw new Error('ERR_SUB_PENDING');
    if (live.some(function (r) { return str_(r.ItemName).toLowerCase() === sub.toLowerCase(); })) throw new Error('ERR_SUB_EXISTS');
    const orig = shipState_(req, rows).items.filter(function (i) { return i.item === item && i.subStatus !== SUB_ST.NO; })[0];
    if (!orig || orig.remainingQty <= 0) throw new Error('ERR_SUB_NOTHING_LEFT');
    const qty = payload.qty === undefined || payload.qty === '' || payload.qty === null ? orig.remainingQty : Math.floor(Number(payload.qty));
    if (!(qty >= 1 && qty <= 100000)) throw new Error('ERR_BAD_QTY');
    const auto = !doctorAccounts_()[req.doctor]; // لا يوجد طبيب يراجع في النظام
    const now = new Date();
    append_('RequestItems', { RequestID: req.id, ItemName: sub, RequestedQty: qty, ApprovedQty: auto ? qty : '',
      SubstituteOf: item, SubStatus: auto ? SUB_ST.OK : SUB_ST.PENDING, SubNote: note, SubBy: user.name, SubAt: now });
    // البديل المعتمد يحل محل المتبقي من الصنف الأصلي
    if (auto) setMany_(t, [{ row: origRow, obj: { ApprovedQty: orig.sentQty } }]);
    logAction_(req.id, 'مستهلك بديل: ' + item + ' ← ' + sub + ' × ' + qty + (auto ? ' (اعتُمد — الطبيب بدون حساب)' : ' (بانتظار موافقة الطبيب)') + (note ? ' — ' + note : ''), user.name);
    res = { request: req, auto: auto, sub: sub, qty: qty };
  });
  if (!res.auto) {
    const rq = res.request;
    nk_('substitute'); notifyUser_(doctorAccounts_()[rq.doctor], 'مستهلك بديل بانتظار موافقتك - ' + requestId + ' · Substitute awaiting your decision', mailMsg_({ order: ['ar', 'en'], id: requestId, req: rq, step: 2,
      ar: { title: 'التموين يقترح مستهلكاً بديلاً', lead: 'الصنف «' + item + '» غير متوفر، واقترح التموين بديلاً له في طلبك.',
        action: 'وافق على البديل أو ارفضه من الموقع. إن رفضته يبقى الصنف الأصلي كما هو ولا يُرسل البديل.', btn: 'افتح الطلب وقرّر',
        lines: [item + ' ← ' + res.sub + ' × ' + res.qty].concat(note ? ['ملاحظة التموين: ' + note] : []), foot: 'وصلك هذا الإيميل لأن الطلب باسمك. رسالة آلية، لا ترد عليها.' },
      en: { title: 'Procurement suggests a substitute item', lead: '“' + item + '” is not available, so procurement suggested a substitute in your request.',
        action: 'Accept or reject the substitute on the website. If you reject it, the original item stays and the substitute is not sent.', btn: 'Open and decide',
        lines: [item + ' → ' + res.sub + ' × ' + res.qty].concat(note ? ['Procurement note: ' + note] : []), foot: 'You received this because the request is in your name. Automatic message, please do not reply.' } }));
  }
  return { status: res.auto ? SUB_ST.OK : SUB_ST.PENDING };
}

/** الطبيب يوافق على البديل (يحل محل المتبقي من الأصلي) أو يرفضه (يبقى الأصلي كما هو) */
function reviewSubstitute_(user, requestId, substitute, accept, reason) {
  requestId = str_(requestId); substitute = str_(substitute);
  let req, of = '';
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    req = mapRequest_(f.row);
    if (!isMyDoctor_(user, req.doctor)) throw new Error('ERR_FORBIDDEN');
    const t = read_('RequestItems');
    const rows = t.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const row = rows.filter(function (r) { return str_(r.ItemName) === substitute && str_(r.SubStatus) === SUB_ST.PENDING; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    of = str_(row.SubstituteOf);
    if (accept) {
      const origRow = rows.filter(function (r) { return str_(r.ItemName) === of && str_(r.SubStatus) !== SUB_ST.NO; })[0];
      const orig = shipState_(req, rows).items.filter(function (i) { return i.item === of && i.subStatus !== SUB_ST.NO; })[0];
      const ups = [{ row: row, obj: { SubStatus: SUB_ST.OK, ApprovedQty: Number(row.RequestedQty) || 0 } }];
      if (str_(row.ReturnID)) {
        const claim = read_('RequestReturns').rows.filter(function (x) { return str_(x.ReturnID) === str_(row.ReturnID); })[0];
        if (!claim || str_(claim.Status) !== 'received' || Number(row.RequestedQty) > Number(claim.Qty)) throw new Error('ERR_CLAIM_APPROVAL_FIRST');
        preserveReceivedLegs_(req);
        if (req.status === ST.RECEIVED || (str_(claim.Source)==='undispatched' && str_(f.row.CancelReason)==='اعتماد رفض الأصناف')) setCells_(f.t, f.row, { Status: ST.PREP, ReceivedAt: '', ApprovedAt: f.row.ApprovedAt || new Date(), CancelReason:'', CancelledAt:'', CancelledBy:'' });
      }
      if (!str_(row.ReturnID) && origRow && orig) ups.push({ row: origRow, obj: { ApprovedQty: orig.sentQty } });
      setMany_(t, ups);
    } else {
      setMany_(t, [{ row: row, obj: { SubStatus: SUB_ST.NO, SubNote: [str_(row.SubNote), clean_(reason, 300) ? 'سبب الرفض: ' + clean_(reason, 300) : ''].filter(String).join(' · ') } }]);
    }
    logAction_(req.id, (accept ? 'وافق الطبيب على البديل: ' : 'رفض الطبيب البديل: ') + of + ' ← ' + substitute + (!accept && reason ? ' — ' + clean_(reason, 300) : ''), user.name);
  });
  const rsn = clean_(reason, 300);
  nk_('substitute'); notifyProcurement_(req.department, (accept ? 'وافق الطبيب على البديل - ' : 'رفض الطبيب البديل - ') + requestId + (accept ? ' · Substitute accepted' : ' · Substitute rejected'), mailMsg_({ order: ['ar', 'en'], id: requestId, req: req, step: 2,
    ar: { title: accept ? 'وافق الطبيب على البديل' : 'رفض الطبيب البديل', lead: of + ' ← ' + substitute,
      action: accept ? 'يمكن إرسال البديل الآن.' : '', lines: accept ? [] : ['الصنف الأصلي باقٍ كما هو.'].concat(rsn ? ['السبب: ' + rsn] : []), btn: 'افتح في التموين' },
    en: { title: accept ? 'The doctor accepted the substitute' : 'The doctor rejected the substitute', lead: of + ' → ' + substitute,
      action: accept ? 'You can send the substitute now.' : '', lines: accept ? [] : ['The original item stays as it is.'].concat(rsn ? ['Reason: ' + rsn] : []), btn: 'Open in procurement' } }));
  return { ok: true };
}

/** الأصناف الحرة بانتظار مراجعة التموين (قسم المستخدم فقط إن كان له قسم) مع عدد الطلبات التي تحتويها */
function getFreeItems_(user) {
  const dept = user.screen === 'procurement' ? userDept_(user) : '';
  const uses = {};
  read_('RequestItems').rows.forEach(function (r) {
    const k = str_(r.ItemName).toLowerCase();
    const u = uses[k] || (uses[k] = { requests: {}, qty: 0 });
    u.requests[str_(r.RequestID)] = true; u.qty += Number(r.RequestedQty) || 0;
  });
  return read_('ItemsCatalog').rows.filter(function (r) {
    if (str_(r.Category) !== FREE_CATEGORY_ || str_(r.AliasOf)) return false;
    const st = str_(r.FreeStatus);
    if (st && st !== FREE_ST.PENDING) return false;
    const d = normDept_(r.Department);
    return !dept || !d || d === dept;
  }).map(function (r) {
    const u = uses[str_(r.ItemName).toLowerCase()] || { requests: {}, qty: 0 };
    return { name: str_(r.ItemName), type: str_(r.ItemType), dept: normDept_(r.Department), by: str_(r.FreeBy), at: r.FreeAt,
      requests: Object.keys(u.requests).filter(String), qty: u.qty };
  });
}

/**
 * قرار التموين على الأصناف الحرة (عدة أصناف دفعة واحدة):
 * decisions = [{ name, action: 'approve' | 'match' | 'reject', price?, matchTo?, reason? }]
 * approve: يصبح صنفاً عادياً بسعره · match: يصبح اسماً بديلاً لصنف موجود (والطلبات المفتوحة تتحول للاسم الأصلي)
 * reject: لا يُطلب مستقبلاً، مع السبب
 */
function reviewFreeItems_(user, decisions) {
  decisions = (decisions || []).filter(function (d) { return d && str_(d.name); });
  if (!decisions.length) throw new Error('ERR_REQUIRED');
  const out = { approved: 0, matched: 0, rejected: 0, renamed: 0 };
  withLock_(function () {
    resetMemo_();
    const t = read_('ItemsCatalog');
    const official = {};
    getCatalog_(false).forEach(function (c) { if (!c.freePending) official[c.name.toLowerCase()] = c.name; });
    const ups = [], renames = [];
    decisions.forEach(function (d) {
      const name = str_(d.name);
      const row = t.rows.filter(function (r) {
        return str_(r.ItemName) === name && str_(r.Category) === FREE_CATEGORY_ && !str_(r.AliasOf) && [FREE_ST.OK, FREE_ST.NO].indexOf(str_(r.FreeStatus)) === -1;
      })[0];
      if (!row) throw new Error('ERR_NOT_FOUND:' + name);
      if (d.action === 'approve') {
        const p = num_(d.price);
        if (d.price === '' || d.price === null || d.price === undefined || isNaN(p) || p < 0 || p > PRICE_MAX) throw new Error('ERR_BAD_PRICE:' + name);
        ups.push({ row: row, obj: { Price: round2_(p), Category: '', FreeStatus: FREE_ST.OK, FreeNote: 'اعتمده ' + user.name } });
        out.approved++;
      } else if (d.action === 'match') {
        const target = official[str_(d.matchTo).toLowerCase()];
        if (!target || target.toLowerCase() === name.toLowerCase()) throw new Error('ERR_BAD_MATCH:' + name);
        ups.push({ row: row, obj: { AliasOf: target, Category: '', FreeStatus: FREE_ST.OK, FreeNote: 'اسم بديل لـ ' + target + ' — ' + user.name } });
        renames.push({ from: name, to: target });
        out.matched++;
      } else if (d.action === 'reject') {
        const reason = clean_(d.reason, 300);
        if (!reason) throw new Error('ERR_REASON_REQUIRED');
        ups.push({ row: row, obj: { FreeStatus: FREE_ST.NO, FreeNote: reason } });
        out.rejected++;
      } else throw new Error('ERR_BAD_DECISION');
    });
    setMany_(t, ups);
    // الطلبات المفتوحة: سطر الاسم الحر الذي لم يُرسل بعد يتحول لاسم التموين (إن لم يكن الصنف الأصلي في نفس الطلب)
    if (renames.length) {
      const it = read_('RequestItems');
      const closed = {};
      requestRows_().forEach(function (r) { const st = str_(r.Status); if (st === ST.RECEIVED || isOff_(st)) closed[str_(r.RequestID)] = true; });
      const byReq = {};
      it.rows.forEach(function (r) { (byReq[str_(r.RequestID)] = byReq[str_(r.RequestID)] || []).push(r); });
      const iu = [];
      renames.forEach(function (m) {
        it.rows.forEach(function (r) {
          const id = str_(r.RequestID);
          if (str_(r.ItemName) !== m.from || r.DispatchedAt || closed[id]) return;
          if ((byReq[id] || []).some(function (x) { return str_(x.ItemName) === m.to; })) return;
          iu.push({ row: r, obj: { ItemName: m.to } });
        });
      });
      if (iu.length) setMany_(it, iu);
      out.renamed = iu.length;
    }
    logAction_('', 'مراجعة الأصناف الحرة: ' + decisions.map(function (d) {
      return d.name + ' ← ' + (d.action === 'approve' ? 'اعتُمد بسعر ' + d.price : d.action === 'match' ? 'اسم بديل لـ ' + d.matchTo : 'رُفض: ' + clean_(d.reason, 120));
    }).join(' · '), user.name);
    resetMemo_();
  });
  return out;
}

function getRequestItemsWithCatalog_(user, requestId) {
  guardSee_(user, requestId);
  const cat = {};
  getCatalog_(true).forEach(function (c) { cat[c.name.toLowerCase()] = c; });
  const noteMap = {};
  itemNotes_(requestId).forEach(function (n) { (noteMap[n.item] = noteMap[n.item] || []).push(n); });
  return mappedItems_(requestId).map(function (it) {
    const c = cat[it.item.toLowerCase()] || {};
    it.commercial = c.commercial || '';
    it.category = c.category || '';
    if (!priceVisible_() || c.priceHidden) it.priceHidden = true; else it.price = c.price || 0;
    it.notes = noteMap[it.item] || [];
    return it;
  });
}

// الكميات تُعدَّل قبل المراجعة أو بعد الاعتماد (حسب المتوفر) — وتُقفل أثناء مراجعة الطبيب وبعد الإرسال
const EDITABLE_APPROVAL = [ST.NEW, ST.APPROVED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV, ST.REJECTED];

function updateItemApproval_(user, requestId, itemName, approvedQty) {
  const req = mapRequest_(findRequest_(requestId).row);
  if (EDITABLE_APPROVAL.indexOf(req.status) === -1) throw new Error('ERR_LOCKED');
  // كميات الطلب الذي يراجعه الطبيب يحددها الطبيب فقط (والنقص يُعالَج بالإرسال الجزئي)
  if (hasApprover_(findRequest_(requestId).row)) throw new Error('ERR_DOCTOR_QTY');
  const qty = Math.floor(Number(approvedQty));
  if (!(qty >= 0 && qty <= 100000)) throw new Error('ERR_BAD_QTY');
  const t = read_('RequestItems');
  const row = t.rows.filter(function (r) { return str_(r.RequestID) === str_(requestId) && str_(r.ItemName) === str_(itemName); })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  if (row.RejectAt) throw new Error('ERR_ITEM_REJECTED');
  // الصنف الذي حلّ محله بديل معتمد مقفل: تعديل كميته يعيده للإرسال فيتكرر مع البديل
  if (t.rows.some(function (r) { return str_(r.RequestID) === str_(requestId) && str_(r.SubstituteOf) === str_(itemName) && str_(r.SubStatus) === SUB_ST.OK; })) throw new Error('ERR_SUB_REPLACED');
  setCells_(t, row, { ApprovedQty: qty });
  logAction_(requestId, 'تعديل الكمية المعتمدة: ' + itemName + ' = ' + qty, user.name);
  return true;
}

/** مفتاح مقارنة لاسم طبيب: بدون ألقاب (Dr / د. / دكتور) ونقاط وشرطات */
function doctorKey_(v) {
  // «ZakhirRais» → «Zakhir Rais» (اسم حساب ملتصق بحروف كبيرة)
  return norm_(String(v === null || v === undefined ? '' : v).replace(/([a-z])([A-Z])/g, '$1 $2')).replace(/[._\-]/g, ' ')
    .replace(/^(dr|doctor|الدكتور|الدكتوره|دكتور|دكتوره|د)\s+/, '').replace(/\s+/g, ' ').trim();
}

/**
 * ربط أسماء الأطباء (كما في Doctors والطلبات) بحسابات المستخدمين ذوي شاشة doctor.
 * لكل حساب طبيب: عمود اختياري DoctorName في Users يحدد الاسم صراحةً؛ وإلا تطابق الاسم
 * بعد التطبيع ("Dr.Sami" = "Dr Sami")؛ وإلا اسم مختصر يطابق طبيباً واحداً فقط
 * ("Dr.Sami" ← "Dr. Sami Al-Duwaihi"). عند وجود أكثر من طبيب محتمل لا يُخمَّن.
 * يرجع { اسم الطبيب: اسم الحساب }.
 */
function doctorAccounts_() {
  if (MEMO_.docAcc) return MEMO_.docAcc;
  const all = doctorNameList_();
  const out = {};
  read_('Users').rows.forEach(function (u) {
    if (roleScreen_(u.Role) !== 'doctor' || !str_(u.Name)) return;
    const acc = str_(u.Name);
    out[acc] = acc;
    doctorMatches_(acc, str_(u.DoctorName), all).forEach(function (n) { if (!out[n]) out[n] = acc; });
  });
  MEMO_.docAcc = out;
  return out;
}

/** كل أسماء الأطباء المعروفة: تبويب Doctors + الأسماء في الطلبات */
function doctorNameList_() {
  const names = {};
  read_('Doctors').rows.forEach(function (r) { if (str_(r.DoctorName)) names[str_(r.DoctorName)] = true; });
  requestRows_().forEach(function (r) { if (str_(r.Doctor)) names[str_(r.Doctor)] = true; });
  return Object.keys(names);
}

/**
 * أسماء الأطباء التي يرتبط بها حساب: الاسم المحدد صراحةً (DoctorName)، وإلا تطابق اسم الحساب.
 * «Dr.MohammedG» ← «Dr. Mohammed Al-Ghamdi»: حرف واحد في اسم الحساب = أول حرف من اسم العائلة (عند تطابق واحد فقط).
 */
function doctorMatches_(acc, explicit, all) {
  if (explicit) {
    const m = all.filter(function (n) { return n === explicit || doctorKey_(n) === doctorKey_(explicit); });
    return m.length ? m : [explicit];
  }
  const key = doctorKey_(acc);
  if (!key) return [];
  const compact = function (x) { return x.replace(/\s+/g, '').replace(/^(al)/, ''); };
  const exact = all.filter(function (n) { return doctorKey_(n) === key || compact(doctorKey_(n)) === compact(key); });
  if (exact.length) return exact;
  const toks = key.split(' ');
  const fuzzy = all.filter(function (n) {
    const nt = doctorKey_(n).split(' ');
    const joined = nt.join('');
    const words = nt.filter(function (w) { return w !== 'al' && w !== 'el'; }).map(function (w) { return w.replace(/^al(?=.{3})/, ''); });
    // كل مقاطع اسم الحساب موجودة في اسم الطبيب (الحرف المفرد = بداية كلمة بعد الاسم الأول)،
    // أو الاسم الملتصق جزء من اسم الطبيب بدون مسافات
    return toks.every(function (t, i) {
      if (t.length === 1 && i > 0) return words.slice(1).some(function (w) { return w.charAt(0) === t; });
      return nt.indexOf(t) !== -1;
    }) || (toks.length === 1 && t0len_(toks[0]) && joined.replace(/al/g, '').indexOf(toks[0].replace(/al/g, '')) !== -1);
  });
  return fuzzy.length === 1 ? fuzzy : [];
}

/** معاينة الربط في شاشة المستخدمين قبل الحفظ */
function previewDoctorLink_(user, name, explicit) {
  return doctorMatches_(str_(name), str_(explicit), doctorNameList_());
}

/**
 * «طبيب جديد» من شاشة المستخدمين: يُضاف لتبويب Doctors (الاسم + العيادات) مربوطاً بالحساب،
 * فيظهر للممرضات ويصل طلباته لصفحته مثل باقي الأطباء. اسم موجود مسبقاً يُربط بدل التكرار.
 */
function newDoctorFor_(account, fields, nd) {
  if (roleScreen_(fields.role) !== 'doctor' || !nd) return;
  const name = clean_(nd.name, 120);
  if (!name) throw new Error('ERR_REQUIRED');
  const have = read_('Doctors').rows.filter(function (r) { return doctorKey_(str_(r.DoctorName)) === doctorKey_(name); })[0];
  if (have) { fields.doctorName = str_(have.DoctorName); return; }
  const clinics = (Array.isArray(nd.clinics) ? nd.clinics : str_(nd.clinics).split(/[,،]/)).map(function (c) { return clean_(c, 120); }).filter(String);
  append_('Doctors', { DoctorName: name, Clinic: clinics.join(', '), LoginName: account });
  resetMemo_();
  fields.doctorName = name;
  logAction_('', 'إضافة طبيب مع حسابه: ' + name + ' ← ' + account, '');
}

/** حساب الطبيب يجب أن يرتبط باسم طبيب — وإلا لن تصله طلباته (تذهب للتموين مباشرة) */
function requireDoctorLink_(name, fields) {
  if (roleScreen_(fields.role) !== 'doctor') return;
  const all = doctorNameList_();
  if (all.length && !doctorMatches_(name, fields.doctorName, all).length) throw new Error('ERR_DOCTOR_LINK');
}

/** هل هذا الطبيب (باسمه في الطلب) هو صاحب الحساب المسجّل؟ */
function isMyDoctor_(user, doctorName) { return doctorAccounts_()[str_(doctorName)] === user.name; }

/** هل للطبيب حساب يستطيع المراجعة به؟ (إن لم يوجد، يُسمح بالإرسال بدون مراجعة) */
function doctorHasAccount_(doctorName) { return !!doctorAccounts_()[str_(doctorName)]; }

/* من يعتمد الطلب: الطبيب صاحب الحساب، أو مدير الفرع لطلبات الهاوس كيبر (Approver) */
const BRANCH_APPROVER_ = 'مدير الفرع';
/** مدراء الفرع (حساباتهم): مدير بفرع محدد، أو بلا فرع = كل الفروع */
function branchManagers_(branch) {
  if (!MEMO_.bm) {
    MEMO_.bm = read_('Users').rows.filter(function (u) { return str_(u.Name) && roleScreen_(u.Role) === 'branch'; })
      .map(function (u) { return { name: str_(u.Name), branch: str_(u.Branch) }; });
  }
  return MEMO_.bm.filter(function (m) { return !m.branch || m.branch === str_(branch); }).map(function (m) { return m.name; });
}
function isBranchApproval_(row) { return str_(row.Approver) === BRANCH_APPROVER_; }
/** هل للطلب من يعتمده في النظام؟ (وإلا يذهب للتموين مباشرة) */
function hasApprover_(row) {
  const fl = storedFlow_(row);
  if (fl) return fl.approval === 'doctor' ? !!str_(row.Doctor) && doctorHasAccount_(str_(row.Doctor)) : fl.approval === 'branch' ? isBranchApproval_(row) && branchManagers_(reqBranch_(row)).length > 0 : false;
  // طلبات قديمة (قبل «مسارات الطلبات») كانت بانتظار مدير الفرع: لا اعتماد — تذهب للتموين مباشرة
  return isBranchApproval_(row) ? false : doctorHasAccount_(str_(row.Doctor));
}

/* =====================================================================
 *  مسارات الطلبات (الإعدادات): لكل نوع طلب — الاعتماد، مرحلة المورّد الخارجي، التوصيل، الاستلام.
 *  المسار يُحفظ على الطلب لحظة رفعه (عمود Flow) فلا يتغير مسار طلب مفتوح إذا عُدّلت الإعدادات بعده.
 * ===================================================================== */
const FLOW_KEY_ = 'RequestFlows';
const FLOW_KINDS_ = ['doctor', 'clinic', 'lab', 'hk'];
const FLOW_DEFAULTS_ = {
  doctor: { approval: 'doctor', vendor: true, delivery: 'box', receipt: 'sign' },
  clinic: { approval: 'none', vendor: true, delivery: 'box', receipt: 'sign' },
  lab: { approval: 'none', vendor: true, delivery: 'direct', receipt: 'sign' },
  hk: { approval: 'none', vendor: true, delivery: 'box', receipt: 'sign' }
};
// الاعتماد المسموح لكل نوع: طلب الطبيب يعتمده الطبيب أو مدير الفرع؛ الباقي مدير الفرع أو بدون (المعمل بلا فرع: بدون)
const FLOW_APPROVALS_ = { doctor: ['doctor', 'branch', 'none'], clinic: ['branch', 'none'], lab: ['none'], hk: ['branch', 'none'] };
function cleanFlow_(kind, f) {
  const d = FLOW_DEFAULTS_[kind]; f = f || {};
  return { approval: FLOW_APPROVALS_[kind].indexOf(f.approval) !== -1 ? f.approval : d.approval, vendor: f.vendor === undefined ? d.vendor : !!f.vendor,
    delivery: f.delivery === 'direct' || f.delivery === 'box' ? f.delivery : d.delivery, receipt: f.receipt === 'auto' || f.receipt === 'sign' ? f.receipt : d.receipt };
}
function flowSettings_() {
  if (MEMO_.flows) return MEMO_.flows;
  let o = {};
  try { o = JSON.parse(str_(getSetting_(FLOW_KEY_, '')) || '{}') || {}; } catch (e) { o = {}; }
  const out = {};
  FLOW_KINDS_.forEach(function (k) { out[k] = cleanFlow_(k, o[k]); });
  return (MEMO_.flows = out);
}
function getRequestFlows_() { return { flows: flowSettings_(), approvals: FLOW_APPROVALS_, defaults: FLOW_DEFAULTS_ }; }
function saveRequestFlows_(user, flows) {
  flows = flows || {};
  const out = {};
  FLOW_KINDS_.forEach(function (k) { out[k] = cleanFlow_(k, flows[k]); });
  const js = JSON.stringify(out);
  withLock_(function () {
    const t = freshTable_('Settings'), row = t.rows.filter(function (r) { return str_(r.Key) === FLOW_KEY_; })[0];
    if (!row) append_('Settings', { Key: FLOW_KEY_, Value: js, Notes: 'مسارات الطلبات من الإعدادات: الاعتماد / مرحلة المورّد / التوصيل / الاستلام لكل نوع طلب — تُطبق على الطلبات الجديدة' });
    else if (str_(row.Value) !== js) setCells_(t, row, { Value: js });
    logAction_('', 'تعديل مسارات الطلبات: ' + js, user.name);
  });
  resetMemo_();
  return getRequestFlows_();
}
/** نوع الطلب لمساره */
function flowKindOf_(row, hk) {
  if (isLabSupply_(row)) return 'lab';
  if (hk) return 'hk';
  return str_(row.Doctor !== undefined ? row.Doctor : row.doctor) ? 'doctor' : 'clinic';
}
function storedFlow_(row) {
  const v = str_(row && row.Flow); if (!v) return null;
  try { const o = JSON.parse(v); return o && FLOW_KINDS_.indexOf(o.kind) !== -1 ? Object.assign({ kind: o.kind }, cleanFlow_(o.kind, o)) : null; } catch (e) { return null; }
}
/** مسار الطلب: المحفوظ عليه، وإلا (طلبات ما قبل المسارات) سلوكه القديم */
function requestFlow_(row) {
  const fl = storedFlow_(row); if (fl) return fl;
  const kind = flowKindOf_(row, false);
  if (kind === 'lab') return { kind: 'lab', approval: 'none', vendor: true, delivery: 'direct', receipt: 'auto' }; // كان يُستلم لحظة الإرسال
  return Object.assign({ kind: kind }, FLOW_DEFAULTS_[kind]);
}
const autoReceipt_ = req => (req.flow || requestFlow_(req)).receipt === 'auto';
const directDelivery_ = req => (req.flow || requestFlow_(req)).delivery === 'direct';
/** هل هذا المستخدم هو من يعتمد هذا الطلب؟ */
function canReview_(user, row) {
  if (isBranchApproval_(row)) return user.screen === 'branch' && branchManagers_(str_(row.Branch)).indexOf(user.name) !== -1;
  return isMyDoctor_(user, str_(row.Doctor));
}
/** هل الطلب مسموح له بالتجهيز/الإرسال؟ (اعتمده من يعتمده، أو لا يوجد من يعتمده) */
function cleared_(row) {
  const st = str_(row.Status);
  return !hasApprover_(row) || st === ST.APPROVED || !!row.ApprovedAt;
}

/**
 * طلب ينتظر قرار الطبيب: طبيبه له حساب ولم يُعتمد بعد.
 * يشمل «مراجعة الطبيب»، والطلبات القديمة «جديد» أو المجهّزة قبل الاعتماد (المسار السابق) — تظهر عند الطبيب تلقائياً.
 */
const AWAITING_DOCTOR = [ST.REVIEW, ST.NEW, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV];
function awaitingDoctor_(row) {
  return AWAITING_DOCTOR.indexOf(str_(row.Status) || ST.NEW) !== -1 && hasApprover_(row) && !cleared_(row);
}

/** سبب منع الانتقال (أو '' إن كان مسموحاً) */
function transitionError_(row, newStatus) {
  const cur0 = str_(row.Status) || ST.NEW;
  // طلب كان «بانتظار الاعتماد» ولم يعد له من يعتمده (مدير الفرع أُلغي) = جديد عند التموين
  const cur = cur0 === ST.REVIEW && !hasApprover_(row) ? ST.NEW : cur0;
  const tr = TRANSITIONS[newStatus];
  if (!tr || tr.from.indexOf(cur) === -1) return 'ERR_BAD_TRANSITION';
  if (newStatus === ST.REVIEW) {
    if (!hasApprover_(row)) return 'ERR_NO_DOCTOR_ACCOUNT';
    if ([ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV].indexOf(cur) !== -1 && cleared_(row)) return 'ERR_BAD_TRANSITION';
  }
  if ((newStatus === ST.PREP || newStatus === ST.SENT) && !cleared_(row)) return 'ERR_NEEDS_APPROVAL';
  return '';
}

/**
 * إلغاء طلبات من التموين (بالجملة) مع السبب — يظهر السبب للممرضة ويصلها إيميل.
 * لا يُلغى طلب أُرسل منه شيء (يُتخطى مع السبب) ولا طلب مستلم أو ملغي أصلاً.
 */
const CANCELLABLE_ = [ST.NEW, ST.REVIEW, ST.APPROVED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV, ST.REJECTED];
function cancelRequests_(user, requestIds, reason) {
  reason = clean_(reason, 500);
  if (!reason) throw new Error('ERR_REASON_REQUIRED');
  const result = { cancelled: [], skipped: [] };
  const toNotify = [];
  withLock_(function () {
    resetMemo_();
    const t = read_('Requests');
    const items = read_('RequestItems').rows;
    (requestIds || []).forEach(function (id) {
      id = str_(id);
      const row = t.rows.filter(function (r) { return str_(r.RequestID) === id; })[0];
      if (!row) { result.skipped.push({ id: id, reason: 'ERR_NOT_FOUND' }); return; }
      const cur = str_(row.Status) || ST.NEW;
      if (CANCELLABLE_.indexOf(cur) === -1) { result.skipped.push({ id: id, from: cur, reason: 'ERR_BAD_TRANSITION' }); return; }
      if (read_('RequestReturns').rows.some(function (r) { return str_(r.RequestID) === id && str_(r.Status) === 'pending'; })) { result.skipped.push({ id: id, reason: 'ERR_RETURN_LOCKED' }); return; }
      const req = mapRequest_(row);
      const st = shipState_(req, items.filter(function (r) { return str_(r.RequestID) === id; }));
      if (st.ships.length) { result.skipped.push({ id: id, from: cur, reason: 'ERR_HAS_SHIPMENTS' }); return; }
      const now = new Date();
      setCells_(t, row, { Status: ST.CANCELLED, CancelReason: reason, CancelledAt: now, CancelledBy: user.name });
      logAction_(id, 'إلغاء الطلب (' + cur + ' ← ' + ST.CANCELLED + ') — السبب: ' + reason, user.name);
      append_('Comments', { Timestamp: now, RequestID: id, Author: user.name, Role: user.role, Message: '⛔ أُلغي الطلب — السبب: ' + reason });
      result.cancelled.push(id);
      toNotify.push(mapRequest_(row));
    });
  });
  toNotify.forEach(function (req) {
    nk_('cancelled'); notifyUser_(req.nurse, 'أُلغي طلبك - ' + req.id + ' · Request cancelled', mailMsg_({ order: ['en', 'ar'], id: req.id, req: req, step: -1,
      en: { title: 'Procurement cancelled your request', lead: 'Reason: ' + reason, lines: ['Do not wait for this request. Raise a new one if you still need the items.'], foot: 'You received this because you raised the request. Automatic message, please do not reply.' },
      ar: { title: 'ألغى التموين طلبك', lead: 'السبب: ' + reason, lines: ['لا تنتظري هذا الطلب — ارفعي طلباً جديداً إن احتجتِ.'], foot: 'وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' } }));
  });
  return result;
}

/**
 * الخيار الثاني لطلب أُرسل جزئياً ثم رُفع متبقيه بطلب جديد: يُلغى الطلب الجديد «مكرراً»
 * ويُكمل التموين إرسال المتبقي من الطلب القديم — مع الإثبات على الطلبين.
 * الجديد: لم يُرسل منه شيء · القديم: لنفس العيادة، غير ملغي، وفيه متبقٍ من صنف واحد على الأقل من أصناف الجديد.
 */
function cancelAsDuplicate_(user, newId, oldId, note) {
  newId = str_(newId);
  oldId = str_(oldId).toUpperCase().replace(/\s+/g, '');
  if (oldId && !/^REQ-/.test(oldId)) oldId = 'REQ-' + oldId.replace(/^-+/, '');
  note = clean_(note, 300);
  if (!oldId) throw new Error('ERR_LINK_REQUIRED');
  if (oldId === newId.toUpperCase()) throw new Error('ERR_LINK_SAME');
  let reason = '', lines = [];
  withLock_(function () {
    resetMemo_();
    const fN = findRequest_(newId);
    const nReq = mapRequest_(fN.row);
    if (CANCELLABLE_.indexOf(nReq.status) === -1) throw new Error('ERR_BAD_TRANSITION');
    const all = read_('RequestItems').rows;
    const nRows = all.filter(function (r) { return str_(r.RequestID) === nReq.id; });
    if (shipState_(nReq, nRows).ships.length) throw new Error('ERR_HAS_SHIPMENTS');
    const oRow = read_('Requests').rows.filter(function (r) { return str_(r.RequestID).toUpperCase() === oldId; })[0];
    if (!oRow) throw new Error('ERR_LINK_NOT_FOUND');
    const oReq = mapRequest_(oRow);
    if (oReq.clinic !== nReq.clinic) throw new Error('ERR_LINK_OTHER_CLINIC');
    if (isOff_(oReq.status)) throw new Error('ERR_LINK_CANCELLED');
    const oSt = shipState_(oReq, all.filter(function (r) { return str_(r.RequestID) === oReq.id; }));
    const want = {}; nRows.forEach(function (r) { want[str_(r.ItemName)] = true; });
    const rem = oSt.items.filter(function (i) { return i.remainingQty > 0 && want[i.item]; });
    if (!rem.length) throw new Error('ERR_LINK_NO_REMAINING');
    lines = rem.map(function (i) { return i.item + ' ×' + i.remainingQty; });
    reason = 'مكرر — المتبقي يُرسل من الطلب ' + oReq.id + (note ? ': ' + note : '');
    oldId = oReq.id;
  });
  const res = cancelRequests_(user, [newId], reason);
  if (!res.cancelled.length) throw new Error((res.skipped[0] && res.skipped[0].reason) || 'ERR_BAD_TRANSITION');
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('Requests');
    const row = t.rows.filter(function (r) { return str_(r.RequestID) === newId; })[0];
    if (row) setCells_(t, row, { DuplicateOf: oldId });
    const m = '🔗 الطلب ' + newId + ' أُلغي لأنه مكرر — المتبقي من هذا الطلب يُرسل منه: ' + lines.join('، ');
    append_('Comments', { Timestamp: new Date(), RequestID: oldId, Author: user.name, Role: user.role, Message: m });
    logAction_(oldId, m, user.name);
  });
  return { cancelled: newId, keep: oldId, lines: lines };
}

/*
 * المكررات: طلب سابق ما أُرسل منه شيء، وجاء بعده طلب أحدث لنفس العيادة والفرع فيه نفس الأصناف (بنفس الكمية أو أكثر)
 * → السابق «مكرر محتمل»: التموين يراجع المقارنة ثم يلغيه كمكرر مربوط بالجديد.
 */
const DUP_OPEN_ = [ST.NEW, ST.REVIEW, ST.APPROVED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV];
function dupItems_(rows) {
  const o = {};
  (rows || []).forEach(function (r) {
    if (str_(r.SubstituteOf) || str_(r.ReturnID)) return;
    const q = targetQty_(r);
    if (q > 0) o[str_(r.ItemName)] = (o[str_(r.ItemName)] || 0) + q;
  });
  return o;
}
/** مقارنة أصناف السابق (a) بالجديد (b): exact = نفس الأصناف والكميات، covers = كل أصناف السابق موجودة بنفس الكمية أو أكثر */
function dupCompare_(a, b) {
  const same = [], more = [], less = [], onlyOld = [], onlyNew = [];
  Object.keys(a).forEach(function (n) {
    if (!(n in b)) onlyOld.push({ item: n, qty: a[n] });
    else if (b[n] === a[n]) same.push({ item: n, qty: a[n] });
    else (b[n] > a[n] ? more : less).push({ item: n, oldQty: a[n], newQty: b[n] });
  });
  Object.keys(b).forEach(function (n) { if (!(n in a)) onlyNew.push({ item: n, qty: b[n] }); });
  const match = !Object.keys(a).length ? 'none' : !onlyOld.length && !less.length ? (!more.length && !onlyNew.length ? 'exact' : 'covers') : same.length + more.length + less.length ? 'partial' : 'none';
  return { match: match, same: same, more: more, less: less, onlyOld: onlyOld, onlyNew: onlyNew };
}
/** n أحدث من o؟ (نفس اللحظة: الرقم الأكبر) */
function dupNewer_(n, o) { const a = toMs_(n.date), b = toMs_(o.date); return a > b || (a === b && str_(n.id) > str_(o.id)); }
function dupOpenOld_(r) { return DUP_OPEN_.indexOf(r.status) !== -1 && !(shipItemsIndex_()[r.id] || []).length && !str_(r.duplicateOf); }
/** فهرس: لكل طلب سابق مفتوح بدون شحنات → أحدث طلب يغطي أصنافه (للبطاقة: شارة «مكرر») */
function dupIndex_() {
  if (MEMO_.dupIdx) return MEMO_.dupIdx;
  const byReq = itemsByRequest_(), out = {}, im = {};
  const itemsOf = function (id) { return im[id] || (im[id] = dupItems_(byReq[id])); };
  const reqs = requestRows_().map(mapRequest_).filter(function (r) { return !isOff_(r.status); });
  const byClinic = {};
  reqs.forEach(function (r) { const k = r.clinic + '|' + r.branch; (byClinic[k] = byClinic[k] || []).push(r); });
  Object.keys(byClinic).forEach(function (k) {
    const list = byClinic[k];
    if (list.length < 2) return;
    list.forEach(function (o) {
      if (!dupOpenOld_(o)) return;
      const a = itemsOf(o.id), ak = Object.keys(a);
      if (!ak.length) return;
      let best = null;
      list.forEach(function (n) {
        if (n.id === o.id || !dupNewer_(n, o)) return;
        const b = itemsOf(n.id);
        if (!ak.every(function (x) { return b[x] >= a[x]; })) return; // فحص سريع قبل المقارنة الكاملة
        const c = dupCompare_(a, b);
        if (c.match !== 'exact' && c.match !== 'covers') return;
        if (!best || (c.match === 'exact' && best.match !== 'exact') || (c.match === best.match && toMs_(n.date) > best.ms)) best = { id: n.id, match: c.match, ms: toMs_(n.date) };
      });
      if (best) out[o.id] = { id: best.id, match: best.match };
    });
  });
  return (MEMO_.dupIdx = out);
}
/** نافذة المراجعة: مقارنة الطلب بكل طلبات نفس العيادة المفتوحة (الأحدث: يُلغى هذا ويحل محله؛ الأقدم المرسل جزئياً: يُلغى هذا ويكمل القديم) */
function findDuplicates_(user, requestId) {
  resetMemo_();
  const f = findRequest_(str_(requestId)), r = mapRequest_(f.row);
  if (!canSee_(user, r)) throw new Error('ERR_FORBIDDEN');
  const byReq = itemsByRequest_(), mine = dupItems_(byReq[r.id]);
  const cands = requestRows_().map(mapRequest_).filter(function (x) { return x.id !== r.id && x.clinic === r.clinic && x.branch === r.branch && !isOff_(x.status) && canSee_(user, x); })
    .map(function (x) {
      const newer = dupNewer_(x, r);
      const c = newer ? dupCompare_(mine, dupItems_(byReq[x.id])) : dupCompare_(dupItems_(byReq[x.id]), mine);
      const st = shipState_(x, byReq[x.id] || []);
      return Object.assign({ id: x.id, date: x.date, status: x.status, type: x.type, doctor: x.doctor, nurse: x.nurse, newer: newer, sentQty: st.sentQty, remainingQty: st.remainingQty,
        remaining: st.items.filter(function (i) { return i.remainingQty > 0; }).map(function (i) { return i.item; }) }, c);
    }).filter(function (x) { return x.match !== 'none'; })
    .sort(function (x, y) { const w = { exact: 0, covers: 1, partial: 2 }; return (w[x.match] - w[y.match]) || (toMs_(y.date) - toMs_(x.date)); });
  return { id: r.id, clinic: r.clinic, branch: r.branch, date: r.date, status: r.status, canCancel: dupOpenOld_(r), items: Object.keys(mine).map(function (n) { return { item: n, qty: mine[n] }; }), candidates: cands.slice(0, 12) };
}
/** إلغاء السابق كمكرر: الطلب الأحدث (keepId) يحل محله — يُشترط أنه يغطي كل أصنافه بنفس الكمية أو أكثر */
function cancelReplacedBy_(user, oldId, keepId, note) {
  oldId = str_(oldId); keepId = str_(keepId).toUpperCase().replace(/\s+/g, '');
  if (keepId && !/^REQ-/.test(keepId)) keepId = 'REQ-' + keepId.replace(/^-+/, '');
  note = clean_(note, 300);
  if (!keepId) throw new Error('ERR_LINK_REQUIRED');
  if (keepId === oldId.toUpperCase()) throw new Error('ERR_LINK_SAME');
  let items = [];
  withLock_(function () {
    resetMemo_();
    const o = mapRequest_(findRequest_(oldId).row);
    if (!canSee_(user, o)) throw new Error('ERR_FORBIDDEN');
    if (DUP_OPEN_.indexOf(o.status) === -1) throw new Error('ERR_BAD_TRANSITION');
    if ((shipItemsIndex_()[o.id] || []).length) throw new Error('ERR_HAS_SHIPMENTS');
    const kRow = read_('Requests').rows.filter(function (r) { return str_(r.RequestID).toUpperCase() === keepId; })[0];
    if (!kRow) throw new Error('ERR_LINK_NOT_FOUND');
    const k = mapRequest_(kRow);
    if (k.clinic !== o.clinic || k.branch !== o.branch) throw new Error('ERR_LINK_OTHER_CLINIC');
    if (isOff_(k.status)) throw new Error('ERR_LINK_CANCELLED');
    if (!dupNewer_(k, o)) throw new Error('ERR_DUP_NOT_NEWER');
    const byReq = itemsByRequest_(), c = dupCompare_(dupItems_(byReq[o.id]), dupItems_(byReq[k.id]));
    if (c.match !== 'exact' && c.match !== 'covers') throw new Error('ERR_DUP_NOT_COVERED:items=' + c.onlyOld.map(function (x) { return x.item; }).concat(c.less.map(function (x) { return x.item; })).map(encodeURIComponent).join('|'));
    items = c.same.concat(c.more).map(function (x) { return x.item + ' ×' + (x.qty || x.oldQty); });
    keepId = k.id; oldId = o.id;
  });
  const res = cancelRequests_(user, [oldId], 'مكرر — حلّ محله الطلب الأحدث ' + keepId + (note ? ': ' + note : ''));
  if (!res.cancelled.length) throw new Error((res.skipped[0] && res.skipped[0].reason) || 'ERR_BAD_TRANSITION');
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('Requests');
    const row = t.rows.filter(function (r) { return str_(r.RequestID) === oldId; })[0];
    if (row) setCells_(t, row, { DuplicateOf: keepId });
    const m = '🔗 الطلب السابق ' + oldId + ' أُلغي لأنه مكرر — هذا الطلب يحل محله: ' + items.join('، ');
    append_('Comments', { Timestamp: new Date(), RequestID: keepId, Author: user.name, Role: user.role, Message: m });
    logAction_(keepId, m, user.name);
  });
  return { cancelled: oldId, keep: keepId, items: items };
}

/** مسؤولو التموين لكل قسم (من «القسم» في حساب موظف التموين) — لعنوان قوائم المتابعة: الأسنان / الجلدية / عام */
function getProcOwners_() {
  const out = { 'أسنان': [], 'جلدية': [], '': [] };
  read_('Users').rows.forEach(function (u) {
    if (roleScreen_(u.Role) !== 'procurement' || !str_(u.Name) || /^(لا|no|0|false)$/i.test(str_(u.Active))) return;
    out[normDept_(u.Department)].push(str_(u.Name));
  });
  return out;
}

function bulkUpdateStatus_(user, requestIds, newStatus, boxes) {
  boxes = boxes || {};
  const tr = TRANSITIONS[newStatus];
  // المراجعة تبدأ تلقائياً برفع الممرضة للطلب — التموين لا يرسل للطبيب
  if (!tr || newStatus === ST.REVIEW) throw new Error('ERR_BAD_STATUS');
  const result = { updated: [], skipped: [] };
  const toNotify = [];
  withLock_(function () {
    resetMemo_();
    const t = read_('Requests');
    (requestIds || []).forEach(function (id) {
      id = str_(id);
      const row = t.rows.filter(function (r) { return str_(r.RequestID) === id; })[0];
      if (!row) { result.skipped.push({ id: id, reason: 'ERR_NOT_FOUND' }); return; }
      const cur = str_(row.Status) || ST.NEW;
      if (newStatus === ST.VENDOR_WAIT && !EXT_BYPASS_ && !Object.keys(extCovered_(id)).length) { result.skipped.push({ id: id, from: cur, reason: 'ERR_NEED_EXT_ORDER' }); return; }
      const why = transitionError_(row, newStatus);
      if (why) { result.skipped.push({ id: id, from: cur, reason: why }); return; }
      if (newStatus === ST.SENT && boxes[id]) {
        try { boxPick_(mapRequest_(row), boxes[id]); } catch (e) { result.skipped.push({ id: id, from: cur, reason: e.message }); return; }
      }
      const upd = { Status: newStatus };
      upd[tr.stamp] = new Date();
      if (newStatus === ST.REVIEW) { upd.RejectionReason = ''; upd.ApprovedAt = ''; }
      setCells_(t, row, upd);
      if (newStatus === ST.SENT) {
        // إرسال كل المتبقي (بالكمية) كشحنة واحدة
        const req = mapRequest_(row);
        req.status = cur; // المتبقي يُحسب على الحالة قبل التغيير (وإلا عُدّ كل شيء مُرسلاً)
        const mine = read_('RequestItems').rows.filter(function (r) { return str_(r.RequestID) === id; });
        const st = shipState_(req, mine);
        const lines = st.items.filter(function (i) { return i.remainingQty > 0; }).map(function (i) { return { name: i.item, qty: i.remainingQty }; });
        if (lines.length) writeShipment_(req, mine, st, lines, user, upd.SentAt, boxes[id]);
        if (autoReceipt_(req)) setCells_(t, row, { Status: ST.RECEIVED, ReceivedAt: upd.SentAt, ReceiverName: req.nurse });
      }
      logAction_(id, 'تغيير الحالة: ' + cur + ' ← ' + newStatus, user.name);
      result.updated.push(id);
      toNotify.push(mapRequest_(row));
    });
  });
  toNotify.forEach(function (req) {
    nk_('shipped'); if (newStatus === ST.SENT) notifyNurseSent_(req);
    nk_('approval'); if (newStatus === ST.REVIEW) notifyUser_(doctorAccounts_()[req.doctor] || req.doctor, 'طلب بانتظار مراجعتك - ' + req.id + ' · Awaiting your approval',
      approvalMail_(req, itemsOf_(req.id).map(function (r) { return { name: str_(r.ItemName), qty: r.RequestedQty }; })));
  });
  return result;
}

/**
 * إرسال شحنة: lines = [{ name, qty }] — qty اختيارية (الافتراضي كل المتبقي من الصنف)،
 * ويُقبل أيضاً ['اسم صنف', ...] للتوافق. يبقى الطلب مفتوحاً حتى تُرسل كل الكميات.
 */
function dispatchItems_(user, requestId, lines, box) {
  lines = (lines || []).map(function (l) {
    if (l && typeof l === 'object') return { name: str_(l.name), qty: l.qty === '' || l.qty === null || l.qty === undefined ? null : Number(l.qty), asset: l.asset && typeof l.asset === 'object' ? l.asset : null };
    return { name: str_(l), qty: null };
  }).filter(function (l) { return l.name; });
  if (!lines.length) throw new Error('ERR_NO_ITEMS');
  let res;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const cur = str_(f.row.Status);
    if (DISPATCHABLE.indexOf(cur) === -1 || !cleared_(f.row)) throw new Error('ERR_NEEDS_APPROVAL');
    const req = mapRequest_(f.row);
    if (box) boxPick_(req, box); // فرع غير صالح يوقف الإرسال قبل كتابة أي شيء
    const rows = read_('RequestItems').rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const st = shipState_(req, rows);
    const byName = {};
    st.items.forEach(function (i) { byName[i.item] = i; });
    const out = [];
    lines.forEach(function (l) {
      const it = byName[l.name];
      if (!it || it.remainingQty <= 0 || out.some(function (o) { return o.name === l.name; })) return;
      const q = l.qty === null ? it.remainingQty : Math.floor(l.qty);
      if (!(q >= 1)) throw new Error('ERR_BAD_QTY');
      if (q > it.remainingQty) throw new Error('ERR_QTY_EXCEEDS');
      out.push({ name: l.name, qty: q, remainingAfter: it.remainingQty - q, target: it.target, asset: l.asset });
    });
    if (!out.length) throw new Error('ERR_NO_ITEMS');
    assetChoices_(req, out); // جهاز/أداة: عهدة العيادة أو على حساب طبيب + الأرقام التسلسلية (قبل كتابة أي شيء)
    const now = new Date();
    const batch = writeShipment_(req, rows, st, out, user, now, box);
    custodyFromShipment_(req, out, batch, user, now);
    const after = shipState_(req, read_('RequestItems').rows.filter(function (r) { return str_(r.RequestID) === req.id; }));
    const units = out.reduce(function (a, l) { return a + l.qty; }, 0);
    logAction_(req.id, 'إرسال الشحنة ' + batch + ': ' + out.map(function (l) {
      return l.name + ' ×' + l.qty + (l.remainingAfter ? ' (باقي ' + l.remainingAfter + ')' : '');
    }).join('، ') + ' — المتبقي من الطلب ' + after.remainingQty + ' قطعة', user.name);
    if (after.allDispatched) {
      const lab = autoReceipt_(req);
      setCells_(f.t, f.row, lab ? { Status: ST.RECEIVED, SentAt: now, ReceivedAt: now, ReceiverName: req.nurse } : { Status: ST.SENT, SentAt: now });
      logAction_(req.id, 'تغيير الحالة: ' + cur + ' ← ' + (lab ? ST.RECEIVED : ST.SENT), user.name);
    }
    res = {
      allSent: after.allDispatched, batch: batch, count: out.length, units: units,
      items: out.map(function (l) { return { item: l.name, qty: l.qty, remaining: l.remainingAfter }; }),
      sent: after.dispatched, total: after.total, remaining: after.total - after.dispatched,
      remainingQty: after.remainingQty, remainingItems: after.remaining, req: mapRequest_(f.row)
    };
  });
  nk_('shipped'); if (res.allSent) notifyNurseSent_(res.req);
  else notifyNursePartial_(res.req, res);
  delete res.req;
  return res;
}

/* =====================================================================
 *  حالة كل صنف داخل الطلبية + التراجع عن خطوة (مع السبب) وسجل التراجعات
 * ===================================================================== */
// صنف غير متوفر في مستودعنا: التموين يبحث عن مورد خارجي (قبل الاتفاق معه) — حالة صنف فقط، الطلب يبقى «قيد التجهيز»
const IT_SOURCING_ = 'جاري البحث عن مورد';
const ITEM_ST = [ST.PREP, IT_SOURCING_, ST.VENDOR_WAIT, ST.VENDOR_RECV]; // قيد التجهيز ← جاري البحث عن مورد ← بانتظار المندوب ← استلم المندوب (ثم الإرسال بالشحنات)

function addReversal_(user, requestId, scope, from, to, reason, details) {
  append_('Reversals', { Timestamp: new Date(), RequestID: str_(requestId), User: user.name, Role: user.role, Scope: scope,
    From: from, To: to, Reason: reason, Details: clean_(details, 500) });
  append_('Comments', { Timestamp: new Date(), RequestID: str_(requestId), Author: user.name, Role: user.role,
    Message: '↩️ تراجع (' + scope + '): ' + from + ' ← ' + to + ' — السبب: ' + reason });
  logAction_(requestId, 'تراجع (' + scope + '): ' + from + ' ← ' + to + ' — السبب: ' + reason, user.name);
}

/**
 * التموين يحدد حالة صنف أو أكثر داخل الطلبية (قبل إرسالها). status = '' لإلغاء الحالة.
 * الرجوع لحالة سابقة يحتاج سبباً ويُسجَّل في سجل التراجعات.
 */
function setItemsStatus_(user, requestId, items, status, reason) {
  status = str_(status);
  reason = clean_(reason, 500);
  if (status && ITEM_ST.indexOf(status) === -1) throw new Error('ERR_BAD_STATUS');
  items = (Array.isArray(items) ? items : [items]).map(str_).filter(String);
  if (!items.length) throw new Error('ERR_NO_ITEMS');
  if (status === ST.VENDOR_WAIT && !EXT_BYPASS_) {
    const cov = extCovered_(requestId), miss = items.filter(function (n) { return !cov[n]; });
    if (miss.length) throw new Error('ERR_NEED_EXT_ORDER:req=' + str_(requestId) + ';items=' + miss.map(encodeURIComponent).join('|'));
  }
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const cur = str_(f.row.Status);
    if ((DISPATCHABLE.indexOf(cur) === -1 && cur !== ST.NEW) || !cleared_(f.row)) throw new Error('ERR_NEEDS_APPROVAL');
    const req = mapRequest_(f.row);
    const ri = read_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const st = shipState_(req, rows);
    const left = {};
    st.items.forEach(function (i) { left[i.item] = i.remainingQty; });
    const now = new Date();
    const ups = [], back = [];
    items.forEach(function (name) {
      const row = rows.filter(function (r) { return str_(r.ItemName) === name; })[0];
      if (!row) throw new Error('ERR_NOT_FOUND');
      if (row.RejectAt) throw new Error('ERR_ITEM_REJECTED');
      if (!(left[name] > 0)) throw new Error('ERR_ITEM_SENT'); // الصنف أُرسل بالكامل — للتراجع استخدم «تراجع خطوة»
      const was = str_(row.ItemStatus);
      if (was === status) return;
      if (ITEM_ST.indexOf(status) < ITEM_ST.indexOf(was)) back.push({ name: name, from: was });
      ups.push({ row: row, obj: { ItemStatus: status, ItemStatusAt: now, ItemStatusBy: user.name }, from: was });
    });
    if (back.length && !reason) throw new Error('ERR_REASON_REQUIRED');
    if (!ups.length) return;
    setMany_(ri, ups.map(function (u) { return { row: u.row, obj: u.obj }; }));
    ups.forEach(function (u) {
      const to = status || 'بدون حالة';
      if (back.some(function (b) { return b.name === str_(u.row.ItemName); })) addReversal_(user, req.id, 'حالة صنف: ' + str_(u.row.ItemName), u.from, to, reason, '');
      else logAction_(req.id, 'حالة صنف: ' + str_(u.row.ItemName) + ' — ' + (u.from || 'بدون حالة') + ' ← ' + to, user.name);
    });
    // بدء العمل على أي صنف = الطلب «قيد التجهيز» (إن لم يكن بدأ)
    if (status && (cur === ST.APPROVED || cur === ST.NEW)) {
      setCells_(f.t, f.row, { Status: ST.PREP, PrepAt: now });
      logAction_(req.id, 'تغيير الحالة: ' + cur + ' ← ' + ST.PREP + ' (بدء تجهيز الأصناف)', user.name);
    }
  });
  return getRequestItemsFull_(user, requestId);
}

/**
 * التموين يرفض صنفاً (أو أكثر) داخل الطلب مع سبب يراه الطبيب والممرضة: غير متوفر، موقوف، مكرر…
 * الكمية المعتمدة تصير ما أُرسل منه فقط (0 إن لم يُرسل شيء) فلا يُرسل ولا يُحسب بعد ذلك.
 * undo = true يعيد الصنف بكميته السابقة (قبل إرسال الطلب كاملاً).
 * رفض كل أصناف طلب لم يُرسل منه شيء غير مسموح — يُلغى الطلب كاملاً بدل ذلك.
 */
function rejectItems_(user, requestId, items, note, undo) {
  note = clean_(note, 500);
  items = (Array.isArray(items) ? items : [items]).map(str_).filter(String);
  if (!items.length) throw new Error('ERR_NO_ITEMS');
  if (!undo && !note) throw new Error('ERR_REASON_REQUIRED');
  let res;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const cur = str_(f.row.Status);
    if ((DISPATCHABLE.indexOf(cur) === -1 && cur !== ST.NEW) || !cleared_(f.row)) throw new Error('ERR_NEEDS_APPROVAL');
    const req = mapRequest_(f.row);
    const ri = tableWithCols_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const st = shipState_(req, rows);
    const byName = {};
    st.items.forEach(function (i) { byName[i.item] = i; });
    const now = new Date();
    const ups = [];
    items.forEach(function (name) {
      const row = rows.filter(function (r) { return str_(r.ItemName) === name; })[0];
      const it = byName[name];
      if (!row || !it) throw new Error('ERR_NOT_FOUND');
      if (undo) {
        if (!row.RejectAt) return;
        ups.push({ row: row, obj: { ApprovedQty: row.RejectQty === undefined ? '' : row.RejectQty, RejectNote: '', RejectBy: '', RejectAt: '', RejectQty: '', LinkedRequest: '' } });
        return;
      }
      if (row.RejectAt) return;
      if (it.replaced || (str_(row.SubstituteOf) && str_(row.SubStatus) !== SUB_ST.OK)) throw new Error('ERR_SUB_REPLACED');
      if (!(it.remainingQty > 0)) throw new Error('ERR_ITEM_SENT');
      ups.push({ row: row, obj: { ApprovedQty: it.sentQty, RejectNote: note, RejectBy: user.name, RejectAt: now, RejectQty: row.ApprovedQty === undefined ? '' : row.ApprovedQty }, it: it });
    });
    if (!ups.length) { res = { changed: 0, req: req }; return; }
    if (!undo) {
      // ما يبقى للإرسال بعد الرفض: لو لا شيء أُرسل ولا شيء باقٍ فالمقصود إلغاء الطلب كاملاً
      const gone = {};
      ups.forEach(function (u) { gone[str_(u.row.ItemName)] = true; });
      const left = st.items.reduce(function (a, i) { return a + (gone[i.item] ? i.sentQty : i.target); }, 0);
      if (left <= 0) throw new Error('ERR_ALL_REJECTED');
    }
    setMany_(ri, ups.map(function (u) { return { row: u.row, obj: u.obj }; }));
    const names = ups.map(function (u) { return str_(u.row.ItemName); });
    const msg = undo ? '↩️ أعاد التموين الصنف للطلب: ' + names.join('، ')
      : '⛔ رفض التموين: ' + names.join('، ') + ' — السبب: ' + note;
    append_('Comments', { Timestamp: now, RequestID: req.id, Author: user.name, Role: user.role, Message: msg });
    logAction_(req.id, msg, user.name);
    const completed = !undo && settleRequest_(f, cur, user, 'بعد رفض المتبقي') === ST.SENT;
    res = { changed: ups.length, names: names, completed: completed, req: mapRequest_(f.row) };
  });
  if (res.changed && !undo) {
    const subject = 'رفض التموين صنفاً من طلبك - ' + requestId + ' · Item rejected by procurement';
    const body = mailMsg_({ order: ['en', 'ar'], id: requestId, req: res.req, step: 2,
      en: { title: 'Procurement rejected ' + (res.names.length > 1 ? res.names.length + ' items' : 'an item') + ' in your request', lead: 'Reason: ' + note, lines: res.names, foot: 'The rest of the request continues as normal. You received this because you raised the request. Automatic message, please do not reply.' },
      ar: { title: 'رفض التموين ' + (res.names.length > 1 ? res.names.length + ' أصناف' : 'صنفاً') + ' من طلبك', lead: 'السبب: ' + note, lines: res.names, foot: 'باقي الطلب يكمل بشكل طبيعي. وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' } });
    nk_('rejected'); notifyUser_(res.req.nurse, subject, body); // الطبيب يراه على الطلب في الموقع (إيميلاته: الاعتماد، البديل، الاستلام فقط)
    if (res.completed) notifyNurseSent_(res.req);
  }
  delete res.req;
  return getRequestItemsFull_(user, requestId);
}

/**
 * إلغاء المتبقي من طلب أُرسل جزئياً لأن الممرضة رفعت المتبقي بطلب جديد (أو أي سبب آخر):
 * الكمية المعتمدة تصير ما أُرسل فعلاً، ويُحفظ السبب ورقم الطلب الجديد إثباتاً («مرفوع بالطلب REQ-…»).
 * linked اختياري لكنه يُتحقق منه: موجود، ليس نفس الطلب، ولنفس العيادة، ويحوي الصنف (على الأقل واحداً منها).
 * items فارغة = كل الأصناف التي بقي منها شيء.
 */
function closeRemaining_(user, requestId, items, reason, linked) {
  reason = clean_(reason, 400);
  linked = str_(linked).toUpperCase().replace(/\s+/g, '');
  if (linked && !/^REQ-/.test(linked)) linked = 'REQ-' + linked.replace(/^-+/, '');
  if (!reason) throw new Error('ERR_REASON_REQUIRED');
  requestId = str_(requestId);
  if (linked && linked === requestId.toUpperCase()) throw new Error('ERR_LINK_SAME');
  let res;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const cur = str_(f.row.Status);
    // أي مرحلة بعد الاعتماد — حتى «تم الإرسال» أو «تم الاستلام» إذا بقي من الطلب شيء لم يُرسل
    if (isOff_(cur) || !cleared_(f.row)) throw new Error('ERR_NEEDS_APPROVAL');
    const req = mapRequest_(f.row);
    const ri = tableWithCols_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const st = shipState_(req, rows);
    if (!st.items.some(function (i) { return i.sentQty > 0; })) throw new Error('ERR_NOT_PARTIAL');
    const want = (Array.isArray(items) ? items : items ? [items] : []).map(str_).filter(String);
    const open = st.items.filter(function (i) { return i.remainingQty > 0 && !i.replaced && (!want.length || want.indexOf(i.item) !== -1); });
    if (!open.length) throw new Error('ERR_NO_ITEMS');
    let lreq = null;
    if (linked) {
      const lr = read_('Requests').rows.filter(function (r) { return str_(r.RequestID).toUpperCase() === linked; })[0];
      if (!lr) throw new Error('ERR_LINK_NOT_FOUND');
      lreq = mapRequest_(lr);
      if (lreq.clinic !== req.clinic) throw new Error('ERR_LINK_OTHER_CLINIC');
      if ([ST.CANCELLED, ST.REJECTED].indexOf(lreq.status) !== -1) throw new Error('ERR_LINK_CANCELLED');
      const has = {};
      ri.rows.forEach(function (r) { if (str_(r.RequestID) === lreq.id) has[str_(r.ItemName)] = true; });
      if (!open.some(function (i) { return has[i.item]; })) throw new Error('ERR_LINK_NO_ITEM');
      linked = lreq.id;
    }
    const now = new Date();
    const note = 'إلغاء المتبقي' + (linked ? ' — مرفوع بالطلب ' + linked : '') + ': ' + reason;
    const ups = open.map(function (it) {
      const row = rows.filter(function (r) { return str_(r.ItemName) === it.item; })[0];
      return { row: row, obj: { ApprovedQty: it.sentQty, RejectNote: note, RejectBy: user.name, RejectAt: now,
        RejectQty: row.ApprovedQty === undefined ? '' : row.ApprovedQty, LinkedRequest: linked } };
    });
    setMany_(ri, ups);
    const lines = open.map(function (i) { return i.item + ' ×' + i.remainingQty; });
    const msg = '✂️ أُلغي المتبقي: ' + lines.join('، ') + (linked ? ' — مرفوع بالطلب ' + linked : '') + ' — السبب: ' + reason;
    append_('Comments', { Timestamp: now, RequestID: req.id, Author: user.name, Role: user.role, Message: msg });
    logAction_(req.id, msg, user.name);
    if (lreq) {
      const m2 = '🔗 هذا الطلب يغطي المتبقي من الطلب ' + req.id + ': ' + lines.join('، ');
      append_('Comments', { Timestamp: now, RequestID: lreq.id, Author: user.name, Role: user.role, Message: m2 });
      logAction_(lreq.id, m2, user.name);
    }
    const completed = settleRequest_(f, cur, user, 'بعد إلغاء المتبقي') === ST.SENT;
    res = { completed: completed, req: mapRequest_(f.row), lines: lines };
  });
  if (res.completed) notifyNurseSent_(res.req);
  return getRequestItemsFull_(user, requestId);
}

/**
 * بعد حذف/رفض صنف لم يبقَ للطلب شيء يُرسل: إن استُلمت كل شحناته يكتمل «تم الاستلام»،
 * وإلا «تم الإرسال» بانتظار استلام ما في الطريق (طلب المعمل يُسلَّم يداً بيد). يرجع الحالة الجديدة أو ''.
 */
function settleRequest_(f, cur, user, why) {
  if ([ST.RECEIVED, ST.CANCELLED, ST.REJECTED].indexOf(cur) !== -1) return '';
  const req = mapRequest_(f.row);
  const after = shipState_(req, read_('RequestItems').rows.filter(function (r) { return str_(r.RequestID) === req.id; }));
  if (!after.allDispatched) return '';
  const now = new Date();
  let to, upd;
  if (autoReceipt_(req)) { to = ST.RECEIVED; upd = { Status: to, SentAt: req.sentAt || now, ReceivedAt: now, ReceiverName: req.nurse }; }
  else if (after.ships.length && after.pending === 0) {
    const names = [];
    let last = 0;
    after.ships.forEach(function (sh) { if (sh.receiver && names.indexOf(sh.receiver) === -1) names.push(sh.receiver); last = Math.max(last, toMs_(sh.receivedAt)); });
    to = ST.RECEIVED; upd = { Status: to, SentAt: req.sentAt || now, ReceivedAt: last ? new Date(last) : now, ReceiverName: names.join('، ') };
  } else if (cur !== ST.SENT) { to = ST.SENT; upd = { Status: to, SentAt: now }; }
  if (!to) return '';
  setCells_(f.t, f.row, upd);
  logAction_(req.id, 'تغيير الحالة: ' + cur + ' ← ' + to + ' (' + why + ')', user.name);
  return to;
}

/**
 * الممرضة تحذف صنفاً خاطئاً من طلبها مع السبب — في أي مرحلة ما دام الصنف لم يُرسل كاملاً
 * (حتى لو استُلمت أصناف أخرى من الطلب). الحذف «ناعم» للتدقيق: يبقى السطر بكميته المطلوبة،
 * والمعتمد يصير ما أُرسل منه فعلاً (غالباً 0) — نفس طريقة رفض التموين، فالمالية لا تحسبه.
 * الصنف المستلم لا يُحذف هنا (الأدمن فقط من «تصحيح الطلبات»).
 */
function removeMyItems_(user, requestId, items, note) {
  if (user.screen === 'nurse') return submitUnshippedRefusal_(user, requestId, Array.isArray(items) ? items : [items], note);
  requestId = str_(requestId);
  note = clean_(note, 500);
  items = (Array.isArray(items) ? items : [items]).map(str_).filter(String);
  if (!items.length) throw new Error('ERR_NO_ITEMS');
  if (!note) throw new Error('ERR_REASON_REQUIRED');
  let res;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    if (str_(f.row.Nurse) !== user.name) throw new Error('ERR_FORBIDDEN');
    const cur = str_(f.row.Status) || ST.NEW;
    if ([ST.RECEIVED, ST.CANCELLED, ST.REJECTED].indexOf(cur) !== -1) throw new Error('ERR_BAD_TRANSITION');
    const req = mapRequest_(f.row);
    const ri = read_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const st = shipState_(req, rows);
    const byName = {};
    st.items.forEach(function (i) { byName[i.item] = i; });
    const now = new Date(), ups = [], gone = {};
    items.forEach(function (name) {
      const row = rows.filter(function (r) { return str_(r.ItemName) === name; })[0], it = byName[name];
      if (!row || !it) throw new Error('ERR_NOT_FOUND');
      if (row.RejectAt) return;
      if (!(it.remainingQty > 0)) throw new Error('ERR_ITEM_SENT');
      gone[name] = true;
      ups.push({ row: row, obj: { ApprovedQty: it.sentQty, RejectNote: note, RejectBy: user.name, RejectAt: now, RejectQty: row.ApprovedQty === undefined ? '' : row.ApprovedQty } });
    });
    if (!ups.length) { res = { changed: 0 }; return; }
    // لا يبقى شيء في الطلب ولم يُرسل شيء: هذا إلغاء للطلب كاملاً (زر «إلغاء الطلب»)
    const left = st.items.reduce(function (a, i) { return a + (gone[i.item] ? i.sentQty : i.target); }, 0);
    if (left <= 0) throw new Error('ERR_ALL_REJECTED');
    setMany_(ri, ups);
    delete MEMO_.sitems;
    const names = Object.keys(gone);
    const msg = '🗑️ حذفت الممرضة: ' + names.join('، ') + ' — السبب: ' + note;
    append_('Comments', { Timestamp: now, RequestID: req.id, Author: user.name, Role: user.role, Message: msg });
    logAction_(req.id, msg, user.name);
    settleRequest_(f, cur, user, 'بعد حذف الممرضة للمتبقي');
    res = { changed: ups.length, names: names, req: mapRequest_(f.row) };
  });
  // التموين قد يكون يجهّزه الآن
  nk_('item_removed'); if (res.changed) notifyProcurement_(res.req.department, 'حذفت الممرضة صنفاً من الطلب - ' + requestId + ' · Item removed by the nurse',
    mailMsg_({ order: ['ar', 'en'], id: requestId, req: res.req, step: 2,
      ar: { title: 'حذفت الممرضة ' + (res.names.length > 1 ? res.names.length + ' أصناف' : 'صنفاً') + ' من الطلب', lead: 'السبب: ' + note, lines: res.names, action: 'لا تجهّز هذا الصنف ولا ترسله.', btn: 'افتح الطلب' },
      en: { title: 'The nurse removed ' + (res.names.length > 1 ? res.names.length + ' items' : 'an item') + ' from the request', lead: 'Reason: ' + note, lines: res.names, action: 'Do not prepare or send this item.', btn: 'Open request' } }));
  return { changed: res.changed };
}

/* =====================================================================
 *  الأدمن: تصحيح طلب — حذف صنف حتى لو استُلم (للأخطاء فقط) مع حفظ القيم الأصلية في سجل التراجعات
 *  التدقيق المالي: المطلوب يبقى كما رُفع، والمعتمد/المرسل/المستلم للصنف تصير 0 — فكل التقارير والمالية
 *  تتفق تلقائياً، والقيم الأصلية والقيمة المالية والسبب ومن حذف في Reversals (ويمكن الاسترجاع).
 * ===================================================================== */
const ADMIN_RM_ = 'حذف صنف (أدمن)', ADMIN_RS_ = 'استرجاع صنف (أدمن)', ADMIN_RM_NOTE_ = 'حذف إداري: ';
/** سعر الوحدة للحسبة: المثبّت عند الاستلام، وإلا سعر الكتالوج الحالي (طلبات ما قبل التثبيت أو لم تُستلم) */
function unitPrice_(it, catPrice) {
  const v = it && it.UnitPrice;
  if (v === '' || v === null || v === undefined) return catPrice;
  const n = num_(v);
  return isNaN(n) ? catPrice : n;
}
/** أسعار الاستلام الفعلية: العهدة صفر (لا تُحسب كمستهلك) */
function receivePrices_() {
  const p = {};
  getCatalog_('raw').forEach(function (c) { p[c.name.toLowerCase()] = c.asset ? 0 : (Number(c.price) || 0); });
  return p;
}
/** يثبّت السعر على سطر الصنف أول مرة يُستلم (السعر الصفر لا يُثبّت: يُسعَّر لاحقاً من الكتالوج) */
function stampPrice_(row, obj, prices) {
  if (row.UnitPrice === '' || row.UnitPrice === null || row.UnitPrice === undefined) { const v = prices[str_(row.ItemName).toLowerCase()] || 0; if (v > 0) obj.UnitPrice = v; }
  return obj;
}
function catalogPrices_() {
  const price = {};
  getCatalog_('raw').forEach(function (c) { price[c.name.toLowerCase()] = Number(c.price) || 0; });
  return price;
}
/** الطلب كاملاً للأدمن: الأصناف بكمياتها وقيمتها، والشحنات، وسجل التراجعات */
function getRequestAudit_(user, requestId) {
  const req = getRequestDetail_(user, str_(requestId));
  const price = catalogPrices_();
  const rows = itemsOf_(req.id);
  const assets = read_('Assets').rows.filter(function (a) { return str_(a.RequestID).split('#')[0] === req.id; });
  req.items.forEach(function (it) {
    const row = rows.filter(function (r) { return str_(r.ItemName) === it.item; })[0] || {};
    it.price = price[it.item.toLowerCase()] || 0;
    it.receivedQty = row.ReceivedQty === '' || row.ReceivedQty === undefined || row.ReceivedQty === null ? '' : num_(row.ReceivedQty) || 0;
    it.value = round2_(it.target * it.price);
    it.adminRemoved = str_(row.RejectNote).indexOf(ADMIN_RM_NOTE_) === 0;
    it.hasAsset = assets.some(function (a) { return str_(a.Item) === it.item; });
  });
  req.total = round2_(req.items.reduce(function (a, i) { return a + i.value; }, 0));
  return req;
}
function adminRemoveItem_(user, requestId, item, reason) {
  requestId = str_(requestId); item = str_(item); reason = clean_(reason, 500);
  if (!reason) throw new Error('ERR_REASON_REQUIRED');
  withLock_(function () {
    resetMemo_(); guardNoReturns_(requestId, item);
    const f = findRequest_(requestId);
    const cur = str_(f.row.Status) || ST.NEW;
    if (cur === ST.CANCELLED) throw new Error('ERR_BAD_TRANSITION');
    const ri = read_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === requestId; });
    const row = rows.filter(function (r) { return str_(r.ItemName) === item; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (str_(row.RejectNote).indexOf(ADMIN_RM_NOTE_) === 0) return;
    // عهدة صُرفت من هذا الصنف (أداة برقم تسلسلي): تُرجَع من شاشة العهدة أولاً
    if (read_('Assets').rows.some(function (a) { return str_(a.RequestID).split('#')[0] === requestId && str_(a.Item) === item; })) throw new Error('ERR_ITEM_HAS_ASSET');
    const req = mapRequest_(f.row);
    const before = shipState_(req, rows);
    const it = before.items.filter(function (i) { return i.item === item; })[0];
    const others = before.items.reduce(function (a, i) { return a + (i.item === item ? 0 : i.target); }, 0);
    if (others <= 0 && !before.ships.length) throw new Error('ERR_ALL_REJECTED');
    const si = read_('ShipmentItems');
    const sRows = si.rows.filter(function (r) { return str_(r.RequestID) === requestId && str_(r.ItemName) === item; });
    const snap = { status: cur, approved: row.ApprovedQty, received: row.ReceivedQty, rejectNote: str_(row.RejectNote), rejectBy: str_(row.RejectBy),
      rejectAt: row.RejectAt ? toMs_(row.RejectAt) : 0, rejectQty: row.RejectQty, ships: sRows.map(function (r) { return [Number(r.Batch), r.Qty, r.ReceivedQty]; }) };
    const value = round2_((it ? it.target : 0) * (catalogPrices_()[item.toLowerCase()] || 0));
    const now = new Date();
    setMany_(ri, [{ row: row, obj: { ApprovedQty: 0, ReceivedQty: row.ReceivedQty === '' || row.ReceivedQty === null || row.ReceivedQty === undefined ? '' : 0,
      RejectNote: ADMIN_RM_NOTE_ + reason, RejectBy: user.name, RejectAt: now, RejectQty: row.RejectAt ? row.RejectQty : (row.ApprovedQty === undefined ? '' : row.ApprovedQty) } }]);
    if (sRows.length) setMany_(si, sRows.map(function (r) { return { row: r, obj: { Qty: 0, ReceivedQty: r.ReceivedQty === '' || r.ReceivedQty === null || r.ReceivedQty === undefined ? '' : 0 } }; }));
    delete MEMO_.sitems; delete MEMO_.rcpt;
    append_('Reversals', { Timestamp: now, RequestID: requestId, User: user.name, Role: user.role, Scope: ADMIN_RM_,
      From: item + ' × ' + (it ? it.target : 0) + (it && it.sentQty ? ' (أُرسل ' + it.sentQty + ')' : '') + ' — ' + value, To: '0', Reason: reason, Details: JSON.stringify(snap).slice(0, 1800) });
    const msg = '🗑️ حذف الأدمن الصنف: ' + item + ' (القيمة ' + value + ') — السبب: ' + reason;
    append_('Comments', { Timestamp: now, RequestID: requestId, Author: user.name, Role: user.role, Message: msg });
    logAction_(requestId, msg, user.name);
    settleRequest_(f, cur, user, 'بعد حذف الأدمن للصنف');
  });
  return getRequestAudit_(user, requestId);
}
/*
 * تعديل كمية صنف (الأدمن، بسبب إلزامي) مع حالته المرسلة: المعتمد = الكمية الجديدة، والمرسل يتبعها
 * (التخفيض يُخصم من آخر شحنة فالأقدم، والزيادة لصنف أُرسل كاملاً تُضاف لآخر شحنة) والمستلم كذلك إن كانت الشحنة مستلمة.
 * يظهر للتموين والممرضة والطبيب فوراً، ويُسجَّل في سجل التراجعات بالقيم السابقة.
 */
const ADMIN_QTY_ = 'تعديل كمية (أدمن)';
function adminSetItemQty_(user, requestId, item, qty, reason) {
  requestId = str_(requestId); item = str_(item); reason = clean_(reason, 500);
  const q = Number(qty);
  if (!(Math.floor(q) === q && q >= 0 && q <= 100000)) throw new Error('ERR_BAD_QTY');
  if (!reason) throw new Error('ERR_REASON_REQUIRED');
  withLock_(function () {
    resetMemo_(); guardNoReturns_(requestId, item);
    const f = findRequest_(requestId);
    const cur = str_(f.row.Status) || ST.NEW;
    if (cur === ST.CANCELLED) throw new Error('ERR_BAD_TRANSITION');
    const ri = read_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === requestId; });
    const row = rows.filter(function (r) { return str_(r.ItemName) === item; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (row.RejectAt) throw new Error('ERR_ITEM_REJECTED');
    if (read_('Assets').rows.some(function (a) { return str_(a.RequestID).split('#')[0] === requestId && str_(a.Item) === item; })) throw new Error('ERR_ITEM_HAS_ASSET');
    const req = mapRequest_(f.row);
    const st = shipState_(req, rows);
    const it = st.items.filter(function (i) { return i.item === item; })[0];
    const old = it ? it.target : 0, sent = it ? it.sentQty : 0;
    if (q === old) return;
    if (q === 0 && st.items.every(function (i) { return i.item === item || i.target === 0; })) throw new Error('ERR_ALL_ZERO');
    const si = read_('ShipmentItems');
    const sRows = si.rows.filter(function (r) { return str_(r.RequestID) === requestId && str_(r.ItemName) === item; })
      .sort(function (a, b) { return Number(b.Batch) - Number(a.Batch); });
    // المرسل الجديد: لا يزيد عن الكمية الجديدة؛ وإن كان الصنف أُرسل كاملاً يبقى كاملاً بالكمية الجديدة
    const want = sent >= old && sent > 0 ? q : Math.min(sent, q);
    const ups = [];
    if (sRows.length && want !== sent) {
      let diff = want - sent;
      sRows.forEach(function (r) {
        if (!diff) return;
        const was = Number(r.Qty) || 0, now = diff > 0 ? was + diff : Math.max(0, was + diff);
        diff -= now - was;
        // شحنة مستلمة: المستلم كاملاً يتبع الكمية الجديدة، والمستلم جزئياً لا يزيد عنها
        const rq = r.ReceivedQty, rcv = rq === '' || rq === null || rq === undefined ? '' : Number(rq) >= was ? now : Math.min(Number(rq) || 0, now);
        ups.push({ row: r, obj: { Qty: now, ReceivedQty: rcv } });
      });
    }
    const snap = { approved: row.ApprovedQty, received: row.ReceivedQty, ships: sRows.map(function (r) { return [Number(r.Batch), r.Qty, r.ReceivedQty]; }) };
    const rcvRow = row.ReceivedQty === '' || row.ReceivedQty === null || row.ReceivedQty === undefined ? '' : (Number(row.ReceivedQty) >= old ? q : Math.min(Number(row.ReceivedQty) || 0, q));
    setMany_(ri, [{ row: row, obj: { ApprovedQty: q, ReceivedQty: rcvRow } }]);
    if (ups.length) setMany_(si, ups);
    delete MEMO_.sitems; delete MEMO_.rcpt;
    const now = new Date();
    append_('Reversals', { Timestamp: now, RequestID: requestId, User: user.name, Role: user.role, Scope: ADMIN_QTY_,
      From: item + ' × ' + old + (sent ? ' (أُرسل ' + sent + ')' : ''), To: String(q) + (want ? ' (أُرسل ' + want + ')' : ''), Reason: reason, Details: JSON.stringify(snap).slice(0, 1800) });
    const msg = '✏️ عدّل الأدمن كمية ' + item + ': ' + old + ' ← ' + q + ' — السبب: ' + reason;
    append_('Comments', { Timestamp: now, RequestID: requestId, Author: user.name, Role: user.role, Message: msg });
    logAction_(requestId, msg, user.name);
    settleRequest_(f, cur, user, 'بعد تعديل الأدمن للكمية');
  });
  return getRequestAudit_(user, requestId);
}
/** استرجاع صنف حذفه الأدمن بقيمه الأصلية (من سجل التراجعات) */
function adminRestoreItem_(user, requestId, item) {
  requestId = str_(requestId); item = str_(item);
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const ri = read_('RequestItems');
    const row = ri.rows.filter(function (r) { return str_(r.RequestID) === requestId && str_(r.ItemName) === item; })[0];
    if (!row || str_(row.RejectNote).indexOf(ADMIN_RM_NOTE_) !== 0) throw new Error('ERR_NOT_FOUND');
    const rv = read_('Reversals').rows.filter(function (r) { return str_(r.RequestID) === requestId && str_(r.Scope) === ADMIN_RM_ && str_(r.From).indexOf(item + ' × ') === 0; }).pop();
    let snap;
    try { snap = JSON.parse(str_(rv && rv.Details)); } catch (e) { snap = null; }
    if (!snap) throw new Error('ERR_NOT_FOUND');
    const now = new Date();
    setMany_(ri, [{ row: row, obj: { ApprovedQty: snap.approved === undefined ? '' : snap.approved, ReceivedQty: snap.received === undefined ? '' : snap.received,
      RejectNote: snap.rejectNote || '', RejectBy: snap.rejectBy || '', RejectAt: snap.rejectAt ? new Date(snap.rejectAt) : '', RejectQty: snap.rejectQty === undefined ? '' : snap.rejectQty } }]);
    const si = read_('ShipmentItems');
    const ups = [];
    (snap.ships || []).forEach(function (x) {
      const r = si.rows.filter(function (y) { return str_(y.RequestID) === requestId && str_(y.ItemName) === item && Number(y.Batch) === x[0]; })[0];
      if (r) ups.push({ row: r, obj: { Qty: x[1], ReceivedQty: x[2] === undefined || x[2] === null ? '' : x[2] } });
    });
    if (ups.length) setMany_(si, ups);
    delete MEMO_.sitems; delete MEMO_.rcpt;
    const cur = str_(f.row.Status);
    if (snap.status && snap.status !== cur) {
      setCells_(f.t, f.row, { Status: snap.status });
      logAction_(requestId, 'تغيير الحالة: ' + cur + ' ← ' + snap.status + ' (استرجاع صنف)', user.name);
    }
    append_('Reversals', { Timestamp: now, RequestID: requestId, User: user.name, Role: user.role, Scope: ADMIN_RS_, From: '0', To: item, Reason: 'استرجاع', Details: '' });
    const msg = '↩️ استرجع الأدمن الصنف: ' + item;
    append_('Comments', { Timestamp: now, RequestID: requestId, Author: user.name, Role: user.role, Message: msg });
    logAction_(requestId, msg, user.name);
  });
  return getRequestAudit_(user, requestId);
}

/*
 * حذف الطلب كاملاً (الأدمن، بسبب إلزامي): تُحذف سطوره من الطلبات والأصناف والشحنات والملاحظات والتعليقات والبلاغات،
 * وتُحفظ قبلها نسخة كاملة في DeletedRequests (+ سطر في Reversals) — التدقيق المالي يعرف ماذا حُذف ومتى ومن وبكم،
 * والطلب يُسترجع كما كان. السجل (Log) يبقى. لا يُحذف طلب صُرفت منه عهدة أو ما زالت شحنته داخل بوكس.
 */
const DEL_TABLES_ = ['Requests', 'RequestItems', 'ShipmentItems', 'Shipments', 'ItemNotes', 'Comments', 'Complaints'];
const ADMIN_DEL_ = 'حذف طلب كامل (أدمن)', ADMIN_UNDEL_ = 'استرجاع طلب محذوف (أدمن)';
function adminDeleteRequest_(user, requestId, reason) {
  requestId = str_(requestId); reason = clean_(reason, 500);
  if (!reason) throw new Error('ERR_REASON_REQUIRED');
  let total = 0;
  withLock_(function () {
    resetMemo_(); guardNoReturns_(requestId);
    const f = findRequest_(requestId);
    if (read_('Assets').rows.some(function (a) { return str_(a.RequestID).split('#')[0] === requestId; })) throw new Error('ERR_ITEM_HAS_ASSET');
    if (read_('Boxes').rows.some(function (b) { return boxLoads_(b.Loads).some(function (l) { return l.split('#')[0] === requestId; }); })) throw new Error('ERR_REQ_IN_BOX');
    const req = mapRequest_(f.row);
    const price = catalogPrices_();
    total = round2_(shipState_(req, itemsOf_(requestId)).items.reduce(function (a, i) { return a + i.target * (price[i.item.toLowerCase()] || 0); }, 0));
    const snap = {}, del = [];
    DEL_TABLES_.forEach(function (name) {
      const t = freshTable_(name);
      const rows = t.rows.filter(function (r) { return str_(r.RequestID) === requestId; });
      if (!rows.length) return;
      snap[name] = rows.map(function (r) { const o = {}; t.headers.forEach(function (h) { if (h && r[h] !== '' && r[h] !== undefined && r[h] !== null) o[h] = r[h]; }); return o; });
      del.push({ t: t, rows: rows });
    });
    const js = JSON.stringify(snap);
    if (js.length > 49000) throw new Error('ERR_TOO_LARGE');
    const now = new Date();
    append_('DeletedRequests', { Timestamp: now, RequestID: requestId, User: user.name, Reason: reason, Clinic: req.clinic, Doctor: req.doctor, Nurse: req.nurse,
      Status: req.status, Total: total, Snapshot: js, RestoredAt: '', RestoredBy: '' });
    append_('Reversals', { Timestamp: now, RequestID: requestId, User: user.name, Role: user.role, Scope: ADMIN_DEL_,
      From: req.status + ' · ' + (snap.RequestItems || []).length + ' صنف — ' + total, To: 'محذوف', Reason: reason, Details: '' });
    // من الأسفل للأعلى حتى لا تتغير أرقام السطور الباقية
    del.forEach(function (d) { d.rows.slice().sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { deleteRow_(d.t, r); }); });
    delete MEMO_.sitems; delete MEMO_.rcpt;
    logAction_(requestId, '🗑️ حذف الأدمن الطلب كاملاً (القيمة ' + total + ') — السبب: ' + reason, user.name);
  });
  return { id: requestId, total: total, deleted: getDeletedRequests_(user) };
}
function getDeletedRequests_(user) {
  return read_('DeletedRequests').rows.filter(function (r) { return str_(r.RequestID); }).map(function (r) {
    return { id: str_(r.RequestID), time: r.Timestamp, user: str_(r.User), reason: str_(r.Reason), clinic: str_(r.Clinic), doctor: str_(r.Doctor),
      nurse: str_(r.Nurse), status: str_(r.Status), total: price_(r.Total) || 0, restoredAt: r.RestoredAt, restoredBy: str_(r.RestoredBy) };
  }).sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); });
}
/** يرجع الطلب المحذوف كما كان بكل سطوره (من النسخة المحفوظة) */
function adminRestoreRequest_(user, requestId) {
  requestId = str_(requestId);
  withLock_(function () {
    resetMemo_();
    const t = freshTable_('DeletedRequests');
    const row = t.rows.filter(function (r) { return str_(r.RequestID) === requestId && !r.RestoredAt; }).pop();
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (read_('Requests').rows.some(function (r) { return str_(r.RequestID) === requestId; })) throw new Error('ERR_EXISTS');
    let snap;
    try { snap = JSON.parse(str_(row.Snapshot)); } catch (e) { snap = null; }
    if (!snap || !snap.Requests) throw new Error('ERR_NOT_FOUND');
    const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
    DEL_TABLES_.forEach(function (name) {
      (snap[name] || []).forEach(function (o) {
        const x = {};
        Object.keys(o).forEach(function (k) { x[k] = typeof o[k] === 'string' && ISO.test(o[k]) ? new Date(o[k]) : o[k]; });
        append_(name, x);
      });
    });
    const now = new Date();
    setCells_(t, row, { RestoredAt: now, RestoredBy: user.name });
    append_('Reversals', { Timestamp: now, RequestID: requestId, User: user.name, Role: user.role, Scope: ADMIN_UNDEL_, From: 'محذوف', To: str_(row.Status), Reason: 'استرجاع', Details: '' });
    delete MEMO_.sitems; delete MEMO_.rcpt;
    logAction_(requestId, '↩️ استرجع الأدمن الطلب المحذوف', user.name);
  });
  return getRequestAudit_(user, requestId);
}

/* =====================================================================
 *  منصة استبيان التمريض: كل بلاغ يُسجَّل في النظام (بلاغ طلب/شحنة، بلاغ عهدة) تُحفظ منه نسخة هنا وتتبع حالته الأصلية.
 *  وما يُرفع من الاستبيان نفسه يبقى في المنصة فقط — لا يُنشئ بلاغاً عند التموين (اتجاه واحد).
 *  الممرضة ترى ما رفعته، والجودة/التنفيذية/الأدمن (صلاحية surveys) يرون الكل ويتابعون ما رُفع من الاستبيان.
 * ===================================================================== */
const NI_SRC_ = { REQ: 'بلاغ طلب/شحنة', ASSET: 'بلاغ عهدة', SURVEY: 'من الاستبيان' };
const NI_ST_ = { NEW: 'جديد', WORK: 'قيد المتابعة', CLOSED: 'مغلق' };
const NI_TYPES_ = ['تأخير الطلبات', 'نقص المستهلكات', 'جودة المستهلكات', 'التعامل والتواصل', 'العهدة والأدوات', 'اقتراح', 'أخرى'];
function issueCopy_(o) {
  try {
    const id = 'NI-' + Utilities.formatDate(new Date(), TZ, 'yyMMddHHmmss') + '-' + Math.floor(Math.random() * 900 + 100);
    const now = new Date();
    append_('NurseIssues', Object.assign({ IssueID: id, Timestamp: now, Status: NI_ST_.NEW, StatusNote: '', UpdatedAt: now, UpdatedBy: '' }, o));
    return id;
  } catch (e) { console.error('issueCopy_', e); return ''; } // النسخة لا تُفشل البلاغ الأصلي
}
/** تحديث حالة النسخة من حالة الأصل (البلاغ أو بلاغ العهدة) */
function issueSync_(sourceId, status, note, by) {
  try {
    const t = tableWithCols_('NurseIssues');
    const row = t.rows.filter(function (r) { return str_(r.SourceID) === str_(sourceId); })[0];
    if (row) setCells_(t, row, { Status: status, StatusNote: note || str_(row.StatusNote), UpdatedAt: new Date(), UpdatedBy: by || '' });
  } catch (e) { console.error('issueSync_', e); }
}
function mapIssue_(r) {
  return { id: str_(r.IssueID), time: r.Timestamp, source: str_(r.Source), sourceId: str_(r.SourceID), requestId: str_(r.RequestID), author: str_(r.Author),
    role: str_(r.Role), clinic: str_(r.Clinic), branch: str_(r.Branch), type: str_(r.Type), message: str_(r.Message), status: str_(r.Status) || NI_ST_.NEW,
    note: str_(r.StatusNote), updatedAt: r.UpdatedAt, updatedBy: str_(r.UpdatedBy), own: str_(r.Source) === NI_SRC_.SURVEY };
}
function getNurseIssues_(user) {
  const all = (user.perms || []).indexOf('surveys') !== -1 || user.screen === 'admin';
  const list = read_('NurseIssues').rows.filter(function (r) { return str_(r.IssueID); }).map(mapIssue_)
    .filter(function (x) { return all ? (!SCOPE_BRANCH_ || !x.branch || inScope_(x.branch)) : x.author === user.name; })
    .sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); });
  return { issues: list, types: NI_TYPES_, statuses: [NI_ST_.NEW, NI_ST_.WORK, NI_ST_.CLOSED], canManage: all, clinics: userClinics_(user) };
}
/** ما يُرفع من الاستبيان: يبقى في المنصة فقط (لا بلاغ عند التموين) */
function addNurseIssue_(user, o) {
  o = o || {};
  const type = NI_TYPES_.indexOf(str_(o.type)) !== -1 ? str_(o.type) : 'أخرى';
  const message = clean_(o.message, 2000);
  if (!message) throw new Error('ERR_REQUIRED');
  const clinic = clean_(o.clinic, 120);
  let id;
  let dup = false;
  withLock_(function () {
    resetMemo_();
    if (recentSame_('NurseIssues', function (r) { return str_(r.Author) === user.name && str_(r.Source) === NI_SRC_.SURVEY && str_(r.Type) === type && str_(r.Message) === message; }, 'Timestamp')) { dup = true; return; }
    id = issueCopy_({ Source: NI_SRC_.SURVEY, SourceID: '', RequestID: '', Author: user.name, Role: user.role, Clinic: clinic, Branch: clinic ? clinicBranch_(clinic) : '', Type: type, Message: message });
  });
  if (dup) return getNurseIssues_(user);
  nk_('survey'); notifyPerm_('surveys', '📝 ملاحظة جديدة من استبيان التمريض (' + type + ') · New nurse survey note', mailMsg_({ order: ['ar', 'en'],
    ar: { title: 'ملاحظة من استبيان التمريض: ' + type, lead: 'من ' + user.name + (clinic ? ' — ' + clinic : '') + ':', lines: [message], btn: 'افتح استبيان التمريض' },
    en: { title: 'Nurse survey note: ' + type, lead: 'From ' + user.name + (clinic ? ' — ' + clinic : '') + ':', lines: [message], btn: 'Open nurse survey' } }));
  return getNurseIssues_(user);
}
/** الجودة/الإدارة تتابع ما رُفع من الاستبيان (النسخ تتبع أصلها فلا تُعدَّل هنا) */
function setNurseIssueStatus_(user, id, status, note) {
  if ([NI_ST_.NEW, NI_ST_.WORK, NI_ST_.CLOSED].indexOf(str_(status)) === -1) throw new Error('ERR_BAD_TRANSITION');
  note = clean_(note, 1000);
  if (status === NI_ST_.CLOSED && !note) throw new Error('ERR_NOTE_REQUIRED');
  let author = '';
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('NurseIssues');
    const row = t.rows.filter(function (r) { return str_(r.IssueID) === str_(id); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (str_(row.Source) !== NI_SRC_.SURVEY) throw new Error('ERR_ISSUE_COPY');
    setCells_(t, row, { Status: status, StatusNote: note || str_(row.StatusNote), UpdatedAt: new Date(), UpdatedBy: user.name });
    author = str_(row.Author);
  });
  nk_('survey'); if (author && author !== user.name && status === NI_ST_.CLOSED) notifyUser_(author, 'أُغلقت ملاحظتك في استبيان التمريض · Your survey note was closed', mailMsg_({ order: ['ar', 'en'],
    ar: { title: 'أُغلقت ملاحظتك', lead: user.name + ':', lines: [note] }, en: { title: 'Your note was closed', lead: user.name + ':', lines: [note] } }));
  return getNurseIssues_(user);
}

/* =====================================================================
 *  الطلبات الخارجية (التموين ← المورد/المندوب):
 *  التموين يختار من طلب ما يحتاجه بالضبط (الصنف والكمية، مع التعديل والحذف) ويجمع أصنافاً لنفس المورد في طلبية واحدة،
 *  ثم يصدّر «طلب عرض سعر» (تُحفظ نسخته كما صُدّرت) ← «تم الإرسال للمندوب» بتاريخ وصول متوقع ← تذكير يوم الموعد وبعده
 *  حتى يضغط «وصلت». الأدمن يرى إحصائية المناديب: عدد الطلبيات، المتأخر، الواصل، ونسخة عرض السعر المرسلة.
 * ===================================================================== */
const EO_ST = { DRAFT: 'مسودة', SENT: 'أُرسل للمندوب', ARRIVED: 'وصل', CANCELLED: 'ملغي' };
function eoItems_(list) {
  if (!Array.isArray(list)) throw new Error('ERR_REQUIRED');
  const out = [];
  list.slice(0, 200).forEach(function (x) {
    x = x || {};
    const item = clean_(x.item, 200), q = Number(x.qty);
    if (!item) return;
    if (!(Math.floor(q) === q && q >= 1 && q <= 100000)) throw new Error('ERR_BAD_QTY');
    out.push({ requestId: clean_(x.requestId, 40), item: item, qty: q, note: clean_(x.note, 300) });
  });
  return out;
}
function mapExtOrder_(r, items, today) {
  const st = str_(r.Status) || EO_ST.DRAFT, exp = str_(r.ExpectedAt) ? ymdStr_(r.ExpectedAt) : '';
  const late = st === EO_ST.SENT && exp && exp < today;
  let snap = null;
  try { snap = str_(r.RfqSnapshot) ? JSON.parse(str_(r.RfqSnapshot)) : null; } catch (e) { snap = null; }
  return { id: str_(r.OrderID), createdAt: r.CreatedAt, createdBy: str_(r.CreatedBy), supplier: str_(r.Supplier), contact: str_(r.Contact), notes: str_(r.Notes),
    status: st, sentAt: r.SentAt, sentBy: str_(r.SentBy), expected: exp, arrivedAt: r.ArrivedAt, arrivedBy: str_(r.ArrivedBy), rfqAt: r.RfqAt, rfq: snap,
    late: !!late, lateDays: late ? Math.round((parseDay_(today).getTime() - parseDay_(exp).getTime()) / 864e5) : 0,
    onTime: st === EO_ST.ARRIVED && exp ? ymdStr_(r.ArrivedAt) <= exp : null,
    items: items[str_(r.OrderID)] || [] };
}
/** «yyyy-MM-dd» بتوقيت الرياض لقيمة تاريخ أو نص */
function ymdStr_(v) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(str_(v))) return str_(v);
  const ms = toMs_(v);
  return ms ? riyadh_(ms) : '';
}
function getExtOrders_(user) {
  const items = {};
  read_('ExtOrderItems').rows.forEach(function (r) {
    if (!str_(r.OrderID)) return;
    (items[str_(r.OrderID)] = items[str_(r.OrderID)] || []).push({ requestId: str_(r.RequestID), item: str_(r.ItemName), qty: Number(r.Qty) || 0, note: str_(r.Note) });
  });
  const today = riyadh_(Date.now());
  const orders = read_('ExtOrders').rows.filter(function (r) { return str_(r.OrderID); }).map(function (r) { return mapExtOrder_(r, items, today); })
    .sort(function (a, b) { return toMs_(b.createdAt) - toMs_(a.createdAt); });
  // إحصائية المناديب/الموردين
  const by = {};
  orders.forEach(function (o) {
    if (o.status === EO_ST.DRAFT || o.status === EO_ST.CANCELLED) return;
    const k = o.supplier || '—', b = by[k] || (by[k] = { supplier: k, orders: 0, open: 0, late: 0, arrived: 0, onTime: 0, delaySum: 0, lastSent: '' });
    b.orders++;
    if (o.status === EO_ST.SENT) { b.open++; if (o.late) b.late++; }
    if (o.status === EO_ST.ARRIVED) { b.arrived++; if (o.onTime) b.onTime++; else if (o.expected) b.delaySum += Math.max(0, Math.round((parseDay_(ymdStr_(o.arrivedAt)).getTime() - parseDay_(o.expected).getTime()) / 864e5)); }
    if (!b.lastSent || toMs_(o.sentAt) > toMs_(b.lastSent)) b.lastSent = o.sentAt;
  });
  const stats = Object.keys(by).map(function (k) {
    const b = by[k];
    b.onTimeRate = b.arrived ? Math.round(b.onTime / b.arrived * 100) : null;
    b.avgDelay = b.arrived - b.onTime > 0 ? Math.round(b.delaySum / (b.arrived - b.onTime) * 10) / 10 : 0;
    delete b.delaySum;
    return b;
  }).sort(function (a, b) { return b.late - a.late || b.open - a.open || b.orders - a.orders; });
  const suppliers = Array.from(new Set(orders.map(function (o) { return o.supplier; }).filter(String))).sort();
  return { orders: orders, stats: stats, suppliers: suppliers, canEdit: user.screen === 'procurement' };
}
function eoRow_(t, id) {
  const row = t.rows.filter(function (r) { return str_(r.OrderID) === str_(id); })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  return row;
}
function eoWriteItems_(id, list) {
  const ti = freshTable_('ExtOrderItems');
  ti.rows.filter(function (r) { return str_(r.OrderID) === id; }).sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { deleteRow_(ti, r); });
  list.forEach(function (x) { append_('ExtOrderItems', { OrderID: id, RequestID: x.requestId, ItemName: x.item, Qty: x.qty, Note: x.note }); });
}
/** حفظ الطلبية كاملة (المورد، التواصل، الملاحظات، الأصناف بكمياتها) — قبل وصولها */
function saveExtOrder_(user, o) {
  o = o || {};
  const supplier = clean_(o.supplier, 120);
  if (!supplier) throw new Error('ERR_SUPPLIER_REQUIRED');
  const list = eoItems_(o.items);
  if (!list.length) throw new Error('ERR_REQUIRED');
  let id = str_(o.id);
  withLock_(function () {
    resetMemo_();
    const now = new Date();
    if (id) {
      const t = tableWithCols_('ExtOrders'), row = eoRow_(t, id);
      if ([EO_ST.ARRIVED, EO_ST.CANCELLED].indexOf(str_(row.Status)) !== -1) throw new Error('ERR_BAD_TRANSITION');
      setCells_(t, row, { Supplier: supplier, Contact: clean_(o.contact, 160), Notes: clean_(o.notes, 1000), UpdatedAt: now });
    } else {
      id = reserveId_('EXT-', function (prefix) { return maxSeq_(freshTable_('ExtOrders').rows, 'OrderID', prefix); }).id;
      append_('ExtOrders', { OrderID: id, CreatedAt: now, CreatedBy: user.name, Supplier: supplier, Contact: clean_(o.contact, 160), Notes: clean_(o.notes, 1000), Status: EO_ST.DRAFT, UpdatedAt: now });
    }
    eoWriteItems_(id, list);
    logAction_('', 'طلبية خارجية ' + id + ' (' + supplier + '): ' + list.length + ' صنف', user.name);
  });
  o.savedId = id;
  return getExtOrders_(user);
}
/**
 * «بانتظار المندوب» لا تُوضع إلا لصنف عليه طلبية خارجية مكتملة: المورد + رقم التواصل + الأصناف + موعد الوصول (أُرسلت للمندوب).
 * يرجع أسماء أصناف الطلب المغطّاة بطلبية كهذه.
 */
let EXT_BYPASS_ = false;
function extCovered_(requestId) {
  const ok = {}, out = {};
  read_('ExtOrders').rows.forEach(function (o) { if (str_(o.Status) === EO_ST.SENT && str_(o.Contact) && str_(o.ExpectedAt) && str_(o.Supplier)) ok[str_(o.OrderID)] = true; });
  read_('ExtOrderItems').rows.forEach(function (x) { if (ok[str_(x.OrderID)] && str_(x.RequestID) === str_(requestId)) out[str_(x.ItemName)] = true; });
  return out;
}
/** نافذة واحدة: تسجيل الطلبية الخارجية كاملة (أو الإضافة لطلبية مفتوحة) ← أُرسلت بموعدها ← حالة الأصناف «بانتظار المندوب» تلقائياً */
function extOrderQuick_(user, p) {
  p = p || {};
  const reqId = str_(p.requestId), list = eoItems_((p.items || []).map(function (x) { return { requestId: reqId, item: x.item, qty: x.qty, note: x.note }; }));
  if (!reqId || !list.length) throw new Error('ERR_REQUIRED');
  const orderId = str_(p.orderId), contact = clean_(p.contact, 160), exp = str_(p.expected);
  let id = orderId;
  if (orderId) {
    const cur = getExtOrders_(user).orders.filter(function (x) { return x.id === orderId; })[0];
    if (!cur || [EO_ST.DRAFT, EO_ST.SENT].indexOf(cur.status) === -1) throw new Error('ERR_NOT_FOUND');
    if (!cur.contact && !contact) throw new Error('ERR_CONTACT_REQUIRED');
    addExtOrderItems_(user, orderId, '', list);
    if (contact && !cur.contact) saveExtOrder_(user, { id: orderId, supplier: cur.supplier, contact: contact, notes: cur.notes, items: getExtOrders_(user).orders.filter(function (x) { return x.id === orderId; })[0].items });
    if (cur.status !== EO_ST.SENT || exp) extOrderStatus_(user, orderId, 'sent', exp || cur.expected);
  } else {
    if (!clean_(p.supplier, 120)) throw new Error('ERR_SUPPLIER_REQUIRED');
    if (contact.replace(/\D/g, '').length < 7) throw new Error('ERR_CONTACT_REQUIRED');
    if (!parseDay_(exp)) throw new Error('ERR_EXPECTED_DATE');
    const o = { supplier: p.supplier, contact: contact, notes: p.notes, items: list };
    saveExtOrder_(user, o); id = o.savedId;
    extOrderStatus_(user, id, 'sent', exp);
  }
  EXT_BYPASS_ = true;
  try {
    setItemsStatus_(user, reqId, list.map(function (x) { return x.item; }), ST.VENDOR_WAIT);
    if (p.setRequest) bulkUpdateStatus_(user, [reqId], ST.VENDOR_WAIT);
  } finally { EXT_BYPASS_ = false; }
  return { orderId: id, orders: getExtOrders_(user) };
}
/**
 * رفع الطلبيات الخارجية من Excel: كل سطر = رقم الطلب، الصنف، العدد، المورد/المندوب، الجوال، التاريخ المتوقع، ملاحظات.
 * يُفحص كل سطر أولاً — لو فيه خطأ واحد ما يُحفظ شيء وتُرجع الأخطاء بأرقام الأسطر.
 * السليم: الأسطر تُجمع لكل (مورد + جوال + تاريخ) في طلبية واحدة «مرسلة»، وأصنافها تصير «بانتظار المندوب».
 */
function extOrderImport_(user, rows) {
  rows = Array.isArray(rows) ? rows.slice(0, 500) : [];
  if (!rows.length) throw new Error('ERR_REQUIRED');
  resetMemo_();
  const byReq = itemsByRequest_(), reqs = {}, errors = [], groups = {}, order = [], seen = {};
  rows.forEach(function (x, i) {
    const line = Number(x.line) || i + 2, err = function (code, extra) { errors.push({ line: line, code: code, item: str_(x.item), extra: extra || '' }); };
    const rid = str_(x.requestId).toUpperCase().replace(/\s+/g, ''), item = str_(x.item), qty = Number(x.qty);
    const sup = clean_(x.supplier, 120), con = clean_(x.contact, 160), exp = str_(x.expected);
    if (!rid) return err('ERR_REQ_ID_REQUIRED');
    let r = reqs[rid];
    if (r === undefined) {
      const row = read_('Requests').rows.filter(function (z) { return str_(z.RequestID).toUpperCase() === rid; })[0];
      r = reqs[rid] = row ? mapRequest_(row) : null;
      if (r) r._st = shipState_(r, byReq[r.id] || []);
    }
    if (!r || !canSee_(user, r)) return err('ERR_NOT_FOUND', rid);
    if (DISPATCHABLE.indexOf(r.status) === -1 && r.status !== ST.NEW) return err('ERR_BAD_TRANSITION', r.status);
    const it = r._st.items.filter(function (z) { return z.item.toLowerCase() === item.toLowerCase(); })[0];
    if (!it) return err('ERR_ITEM_NOT_IN_REQUEST', rid);
    if (it.rejected) return err('ERR_ITEM_REJECTED');
    if (!(it.remainingQty > 0)) return err('ERR_ITEM_SENT');
    if (!(Number.isInteger(qty) && qty >= 1 && qty <= 100000)) return err('ERR_BAD_QTY');
    if (!sup) return err('ERR_SUPPLIER_REQUIRED');
    if (con.replace(/\D/g, '').length < 7) return err('ERR_CONTACT_REQUIRED');
    if (!parseDay_(exp)) return err('ERR_EXPECTED_DATE');
    const dk = r.id + '|' + it.item;
    if (seen[dk]) return err('ERR_DUP_LINE', seen[dk]);
    seen[dk] = line;
    const gk = sup.toLowerCase() + '|' + con.replace(/\D/g, '') + '|' + exp;
    if (!groups[gk]) { groups[gk] = { supplier: sup, contact: con, expected: exp, notes: [], items: [] }; order.push(gk); }
    groups[gk].items.push({ requestId: r.id, item: it.item, qty: qty, note: clean_(x.notes, 200) });
    if (clean_(x.notes, 200) && groups[gk].notes.indexOf(clean_(x.notes, 200)) === -1) groups[gk].notes.push(clean_(x.notes, 200));
  });
  if (errors.length) return { ok: false, errors: errors.slice(0, 100) };
  const ids = [], byR = {};
  order.forEach(function (gk) {
    const g = groups[gk], o = { supplier: g.supplier, contact: g.contact, notes: g.notes.join(' · ').slice(0, 300), items: eoItems_(g.items) };
    saveExtOrder_(user, o);
    extOrderStatus_(user, o.savedId, 'sent', g.expected);
    ids.push(o.savedId);
    g.items.forEach(function (x) { (byR[x.requestId] = byR[x.requestId] || []).push(x.item); });
  });
  EXT_BYPASS_ = true;
  try { Object.keys(byR).forEach(function (rid) { setItemsStatus_(user, rid, byR[rid], ST.VENDOR_WAIT); }); }
  finally { EXT_BYPASS_ = false; }
  return { ok: true, orders: ids, items: rows.length, requests: Object.keys(byR).length, list: getExtOrders_(user) };
}
/** من بطاقة الطلب: إضافة أصناف لطلبية موجودة لنفس المورد (أو طلبية جديدة) — نفس الصنف من نفس الطلب تُجمع كميته */
function addExtOrderItems_(user, orderId, supplier, items) {
  const list = eoItems_(items);
  if (!list.length) throw new Error('ERR_REQUIRED');
  orderId = str_(orderId);
  if (!orderId) return saveExtOrder_(user, { supplier: supplier, items: list });
  const cur = getExtOrders_(user).orders.filter(function (x) { return x.id === orderId; })[0];
  if (!cur) throw new Error('ERR_NOT_FOUND');
  const merged = cur.items.slice();
  list.forEach(function (x) {
    const same = merged.filter(function (m) { return m.item === x.item && m.requestId === x.requestId; })[0];
    if (same) same.qty += x.qty; else merged.push(x);
  });
  return saveExtOrder_(user, { id: orderId, supplier: cur.supplier, contact: cur.contact, notes: cur.notes, items: merged });
}
function deleteExtOrder_(user, id) {
  withLock_(function () {
    resetMemo_();
    const t = freshTable_('ExtOrders'), row = eoRow_(t, id);
    if (str_(row.Status) !== EO_ST.DRAFT) throw new Error('ERR_BAD_TRANSITION');
    eoWriteItems_(str_(id), []);
    deleteRow_(t, row);
    logAction_('', 'حذف طلبية خارجية (مسودة) ' + id, user.name);
  });
  return getExtOrders_(user);
}
/** نسخة طلب عرض السعر كما صُدّرت (للأدمن لاحقاً): المورد والأصناف والكميات والوقت ومن صدّرها */
function eoSnapshot_(t, row, user) {
  const id = str_(row.OrderID);
  const items = read_('ExtOrderItems').rows.filter(function (r) { return str_(r.OrderID) === id; })
    .map(function (r) { return { requestId: str_(r.RequestID), item: str_(r.ItemName), qty: Number(r.Qty) || 0, note: str_(r.Note) }; });
  const now = new Date();
  const snap = { id: id, supplier: str_(row.Supplier), contact: str_(row.Contact), notes: str_(row.Notes), items: items, at: now.toISOString(), by: user.name };
  setCells_(t, row, { RfqAt: now, RfqSnapshot: JSON.stringify(snap).slice(0, 45000) });
  return snap;
}
function extOrderRfq_(user, id) {
  let snap;
  withLock_(function () { resetMemo_(); const t = tableWithCols_('ExtOrders'); snap = eoSnapshot_(t, eoRow_(t, id), user); });
  return snap;
}
/** sent (expected = yyyy-MM-dd) · arrived · cancel */
function extOrderStatus_(user, id, action, expected) {
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('ExtOrders'), row = eoRow_(t, id), cur = str_(row.Status) || EO_ST.DRAFT, now = new Date();
    if (action === 'sent') {
      if ([EO_ST.DRAFT, EO_ST.SENT].indexOf(cur) === -1) throw new Error('ERR_BAD_TRANSITION');
      const exp = str_(expected);
      if (!parseDay_(exp)) throw new Error('ERR_EXPECTED_DATE');
      if (exp < riyadh_(Date.now())) throw new Error('ERR_EXPECTED_PAST');
      if (!str_(row.RfqSnapshot)) eoSnapshot_(t, row, user);
      setCells_(t, row, cur === EO_ST.SENT ? { ExpectedAt: exp, RemindedOn: '', UpdatedAt: now }
        : { Status: EO_ST.SENT, SentAt: now, SentBy: user.name, ExpectedAt: exp, RemindedOn: '', UpdatedAt: now });
      logAction_('', 'طلبية خارجية ' + id + ': ' + (cur === EO_ST.SENT ? 'تعديل موعد الوصول ' : 'أُرسلت للمندوب — الوصول المتوقع ') + exp, user.name);
    } else if (action === 'arrived') {
      if (cur !== EO_ST.SENT) throw new Error('ERR_BAD_TRANSITION');
      setCells_(t, row, { Status: EO_ST.ARRIVED, ArrivedAt: now, ArrivedBy: user.name, UpdatedAt: now });
      logAction_('', 'طلبية خارجية ' + id + ': وصلت', user.name);
    } else if (action === 'cancel') {
      if ([EO_ST.ARRIVED, EO_ST.CANCELLED].indexOf(cur) !== -1) throw new Error('ERR_BAD_TRANSITION');
      setCells_(t, row, { Status: EO_ST.CANCELLED, UpdatedAt: now });
      logAction_('', 'طلبية خارجية ' + id + ': أُلغيت', user.name);
    } else throw new Error('ERR_BAD_TRANSITION');
  });
  return getExtOrders_(user);
}
/** تذكير التموين بالطلبيات التي حان موعد وصولها أو تأخرت (مرة يومياً لكل طلبية) */
function extOrderReminders_(nowMs) {
  const today = riyadh_(nowMs || Date.now());
  const due = [];
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('ExtOrders');
    t.rows.forEach(function (r) {
      if (str_(r.Status) !== EO_ST.SENT) return;
      const exp = ymdStr_(r.ExpectedAt);
      if (!exp || exp > today || ymdStr_(r.RemindedOn) === today) return;
      setCells_(t, r, { RemindedOn: today });
      due.push({ id: str_(r.OrderID), supplier: str_(r.Supplier), exp: exp, late: exp < today, to: [str_(r.SentBy), str_(r.CreatedBy)].filter(String) });
    });
  });
  due.forEach(function (o) {
    const subject = (o.late ? '⏰ طلبية خارجية متأخرة: ' : '📦 موعد وصول طلبية خارجية اليوم: ') + o.id + ' (' + o.supplier + ') · External order ' + (o.late ? 'late' : 'due today');
    const body = mailMsg_({ order: ['ar', 'en'],
      ar: { title: o.late ? 'طلبية متأخرة عن موعدها' : 'موعد وصول طلبية اليوم', lead: o.id + ' — ' + o.supplier + ' · الموعد ' + o.exp, action: 'تابع مع المندوب، واضغط «وصلت» عند الاستلام أو عدّل الموعد.', btn: 'افتح الطلبات الخارجية' },
      en: { title: o.late ? 'External order is late' : 'External order due today', lead: o.id + ' — ' + o.supplier + ' · due ' + o.exp, action: 'Follow up with the rep; press «Arrived» on receipt or change the date.', btn: 'Open external orders' } });
    const names = o.to.filter(function (x, i, a) { return a.indexOf(x) === i; });
    nk_('external'); if (names.length) names.forEach(function (n) { notifyUser_(n, subject, body); }); else notifyRole_('procurement', subject, body);
  });
  return due.length;
}

/** الحالة السابقة لطلب حسب أختامه الزمنية (للتراجع) */
function prevStatus_(row, from) {
  if (from === ST.SENT) return row.VendorReceivedAt ? ST.VENDOR_RECV : row.PrepAt ? ST.PREP : (row.ApprovedAt ? ST.APPROVED : ST.NEW);
  if (from === ST.VENDOR_RECV) return ST.VENDOR_WAIT;
  if (from === ST.VENDOR_WAIT) return ST.PREP;
  if (from === ST.PREP) return row.ApprovedAt ? ST.APPROVED : ST.NEW;
  return '';
}
/**
 * ما الذي سيُتراجع عنه: آخر شحنة لم تستلمها العيادة (أُرسلت بالغلط) — وإلا حالة الطلب خطوة للخلف.
 * الشحنة المستلمة بالتوقيع لا يُتراجع عنها.
 */
function revertPlan_(requestId) {
  const f = findRequest_(requestId);
  const req = mapRequest_(f.row);
  const rows = itemsOf_(req.id);
  const st = shipState_(req, rows);
  const cur = str_(f.row.Status) || ST.NEW;
  const last = st.ships.length ? st.ships[st.ships.length - 1] : null;
  if (last && !last.received) {
    const to = cur === ST.SENT ? prevStatus_(f.row, ST.SENT) : cur;
    return { f: f, req: req, st: st, plan: { can: true, kind: 'shipment', batch: last.batch, from: 'الشحنة ' + last.batch + ' (' + last.units + ' قطعة)', status: cur, to: to,
      items: last.items.map(function (i) { return { item: i.item, qty: i.qty }; }) } };
  }
  const to = [ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV].indexOf(cur) !== -1 ? prevStatus_(f.row, cur) : '';
  if (to) return { f: f, req: req, st: st, plan: { can: true, kind: 'status', from: cur, status: cur, to: to } };
  return { f: f, req: req, st: st, plan: { can: false, status: cur, reason: last && last.received ? 'ERR_SHIPMENT_RECEIVED' : 'ERR_NOTHING_TO_REVERT' } };
}

/** التراجع عن خطوة (التموين) — السبب إلزامي ويُسجَّل مع الوقت في سجل التراجعات */
function revertStep_(user, requestId, reason, expected) {
  reason = clean_(reason, 500);
  if (reason.length < 3) throw new Error('ERR_REASON_REQUIRED');
  let out, notify = null;
  withLock_(function () {
    resetMemo_(); guardNoReturns_(requestId);
    const p = revertPlan_(requestId), plan = p.plan, f = p.f;
    if (!plan.can) throw new Error(plan.reason);
    // ما عرضته الواجهة يجب أن يطابق الحالة الآن (لا نتراجع عن شيء غيّره شخص آخر للتو)
    if (expected && (expected.kind !== plan.kind || (plan.kind === 'shipment' && Number(expected.batch) !== plan.batch) || expected.status !== plan.status)) throw new Error('ERR_CONFLICT');
    const now = new Date();
    if (plan.kind === 'shipment') {
      const si = freshTable_('ShipmentItems');
      si.rows.filter(function (r) { return str_(r.RequestID) === p.req.id && Number(r.Batch) === plan.batch; })
        .sort(function (a, b) { return b._row - a._row; })
        .forEach(function (r) { sheet_('ShipmentItems').deleteRow(r._row); });
      markDirty_('ShipmentItems'); delete MEMO_.sitems;
      try { unloadBox_(p.req.id, plan.batch, user.name, 'إلغاء الشحنة'); } catch (e) { console.error('unloadBox_', e); }
      removeShipmentCustody_(p.req.id, plan.batch);
      const ri = read_('RequestItems');
      const b = batchesOf_(ri.rows.filter(function (r) { return str_(r.RequestID) === p.req.id; }));
      setMany_(ri, ri.rows.filter(function (r) { return str_(r.RequestID) === p.req.id && r.DispatchedAt && b.of(r) === plan.batch; })
        .map(function (r) { return { row: r, obj: { DispatchedAt: '', DispatchBatch: '' } }; }));
      if (plan.status === ST.SENT) setCells_(f.t, f.row, { Status: plan.to, SentAt: '' });
      addReversal_(user, p.req.id, 'إلغاء شحنة أُرسلت', plan.from + ' · ' + plan.status, plan.to, reason,
        plan.items.map(function (i) { return i.item + ' ×' + i.qty; }).join('، '));
      notify = { nurse: p.req.nurse, subject: 'إلغاء شحنة من طلبك - ' + p.req.id + ' (الشحنة ' + plan.batch + ') · Shipment cancelled',
        body: mailMsg_({ order: ['en', 'ar'], id: p.req.id, req: p.req, step: 2, urgent: true,
          en: { title: 'Shipment ' + plan.batch + ' was cancelled (sent by mistake)', lead: 'Reason: ' + reason, action: 'Do not sign for this shipment. A correct one will follow.', foot: 'You received this because you raised the request. Automatic message, please do not reply.' },
          ar: { title: 'أُلغيت الشحنة ' + plan.batch + ' من طلبك (أُرسلت بالخطأ)', lead: 'السبب: ' + reason, action: 'لا تؤكدي استلامها — ستصلك شحنة صحيحة لاحقاً.', foot: 'وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' },
          items: mailItems_(plan.items, [['الكمية', 'Qty', function (i) { return i.qty; }]]) }) };
    } else {
      const clear = {}; clear[TRANSITIONS[plan.status].stamp] = '';
      setCells_(f.t, f.row, Object.assign({ Status: plan.to }, clear));
      addReversal_(user, p.req.id, 'حالة الطلب', plan.status, plan.to, reason, '');
    }
    out = plan;
  });
  nk_('reverted'); if (notify) notifyUser_(notify.nurse, notify.subject, notify.body);
  return { reverted: out, request: getRequestItemsFull_(user, requestId) };
}

/** سجل التراجعات للجودة والإدارة (والتموين): opts = { from, to } */
function getReversals_(user, opts) {
  opts = opts || {};
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  const ids = scopedRequestIds_();
  return read_('Reversals').rows.filter(function (r) {
    const ms = toMs_(r.Timestamp);
    return str_(r.RequestID) && (!ids || ids[str_(r.RequestID)]) && (!from || ms >= from.getTime()) && (!to || ms <= to.getTime());
  }).map(function (r) {
    return { time: r.Timestamp, requestId: str_(r.RequestID), user: str_(r.User), role: str_(r.Role), scope: str_(r.Scope),
      from: str_(r.From), to: str_(r.To), reason: str_(r.Reason), details: str_(r.Details) };
  }).sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); }).slice(0, 300);
}

/**
 * قرار الطبيب على طلب الممرضة: اعتماد (مع تعديل الكميات اختيارياً) أو رفض مع السبب.
 * qtys = [{ item, qty }] — الكمية المعتمدة لكل صنف (0 = لا يُصرف).
 */
function doctorReview_(user, requestId, decision, reason, itemNotes, qtys) {
  reason = clean_(reason, 1000);
  if (decision !== 'اعتمد' && decision !== 'رفض') throw new Error('ERR_BAD_DECISION');
  if (decision === 'رفض' && !reason) throw new Error('ERR_REASON_REQUIRED');
  let req;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    req = mapRequest_(f.row);
    if (!canReview_(user, f.row)) throw new Error('ERR_FORBIDDEN');
    if (req.status !== ST.REVIEW && !awaitingDoctor_(f.row)) throw new Error('ERR_BAD_TRANSITION');
    const status = decision === 'اعتمد' ? ST.APPROVED : ST.REJECTED;
    const now = new Date();
    if (decision === 'اعتمد' && Array.isArray(qtys) && qtys.length) {
      const ri = read_('RequestItems');
      const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
      const changes = [];
      const ups = [];
      qtys.forEach(function (x) {
        const row = rows.filter(function (r) { return str_(r.ItemName) === str_(x && x.item); })[0];
        if (!row) return;
        const q = Math.floor(Number(x.qty));
        if (!(q >= 0 && q <= 100000) || String(x.qty).trim() === '') throw new Error('ERR_BAD_QTY');
        if (q !== targetQty_(row)) { changes.push(str_(row.ItemName) + ': ' + targetQty_(row) + ' ← ' + q); }
        ups.push({ row: row, obj: { ApprovedQty: q } });
      });
      if (ups.length && ups.every(function (u) { return u.obj.ApprovedQty === 0; })) throw new Error('ERR_ALL_ZERO');
      setMany_(ri, ups);
      if (changes.length) logAction_(requestId, (req.approver === 'branch' ? 'مدير الفرع' : 'الطبيب') + ' عدّل الكميات: ' + changes.join('، '), user.name);
    }
    setCells_(f.t, f.row, { Status: status, ReviewedAt: now, ApprovedAt: decision === 'اعتمد' ? now : '', RejectionReason: decision === 'رفض' ? reason : '' });
    req.status = status;
    const who = req.approver === 'branch' ? 'مدير الفرع' : 'الطبيب';
    logAction_(requestId, (decision === 'اعتمد' ? 'اعتماد ' + who : 'رفض ' + who + ': ' + reason), user.name);
  });
  (itemNotes || []).forEach(function (n) {
    if (n && str_(n.note)) addItemNote_(user, requestId, n.item, n.note);
  });
  if (reason && decision === 'اعتمد') addComment_(user, requestId, reason);
  const where = ' (عيادة ' + req.clinic + (req.branch ? ' · فرع ' + req.branch : '') + ')';
  if (decision === 'اعتمد') {
    const byBm = req.approver === 'branch', em = req.type === 'طارئ';
    const apItems = itemsOf_(requestId).filter(function (r) { return !(str_(r.SubstituteOf) && str_(r.SubStatus) !== SUB_ST.OK); })
      .map(function (r) { return { name: str_(r.ItemName), req: r.RequestedQty, ok: targetQty_(r) }; });
    nk_('proc_new'); notifyProcurement_(req.department, (em ? '🚨 طلب طارئ معتمد - ' : 'طلب معتمد جاهز للتجهيز - ') + requestId + ' · Approved, needs preparing', mailMsg_({ order: ['ar', 'en'], id: requestId, req: req, step: 2, urgent: em,
      ar: { title: 'اعتمد ' + (byBm ? 'مدير الفرع ' : '') + user.name + ' الطلب' + (em ? ' الطارئ' : ''), lead: (byBm ? 'معتمد من مدير الفرع' : 'معتمد من الطبيب') + ' · بحاجة لتجهيز.',
        action: em ? 'جهّز الطلب الطارئ وأرسله خلال المهلة.' : 'جهّز الطلب وأرسله في موعد الصرف.', btn: 'افتح في التموين', lines: reason ? ['ملاحظة: ' + reason] : [] },
      en: { title: user.name + ' approved the' + (em ? ' emergency' : '') + ' request', lead: (byBm ? 'Branch manager approved' : 'Doctor approved') + ' · needs preparing.',
        action: em ? 'Prepare and dispatch the emergency request within the deadline.' : 'Prepare and dispatch it on the dispatch day.', btn: 'Open in procurement', lines: reason ? ['Note: ' + reason] : [] },
      items: mailItems_(apItems, [['المطلوب', 'Requested', function (i) { return i.req; }], ['المعتمد', 'Approved', function (i) { return i.ok; }]]) }));
  } else {
    const who = req.approver === 'branch' ? 'مدير الفرع' : 'الطبيب';
    const whoEn = req.approver === 'branch' ? 'the branch manager' : 'the doctor';
    nk_('rejected'); notifyUser_(req.nurse, 'رفض ' + who + ' للطلب - ' + requestId + ' · Request rejected', mailMsg_({ order: ['en', 'ar'], id: requestId, req: req, step: 1, urgent: true,
      en: { title: 'Your request was rejected by ' + whoEn, lead: user.name + ' rejected it. Reason: ' + reason, action: 'Edit the request and send it again from «My requests».', btn: 'Open request', foot: 'You received this because you raised the request. Automatic message, please do not reply.' },
      ar: { title: 'رفض ' + who + ' طلبك', lead: 'رفضه ' + user.name + '. السبب: ' + reason, action: 'يمكنك مراجعة الطلب وإعادة إرساله من شاشة «طلباتي».', btn: 'افتح الطلب', foot: 'وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' } }));
  }
  return true;
}

/** الممرضة تعيد إرسال طلب مرفوض للطبيب (مع ملاحظة اختيارية) */
function resubmitRequest_(user, requestId, note) {
  note = clean_(note, 1000);
  guardSee_(user, requestId);
  let req;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const why = transitionError_(f.row, ST.REVIEW);
    if (why || str_(f.row.Status) !== ST.REJECTED) throw new Error(why || 'ERR_BAD_TRANSITION');
    setCells_(f.t, f.row, { Status: ST.REVIEW, ReviewAt: new Date(), RejectionReason: '', ApprovedAt: '' });
    req = mapRequest_(f.row);
    logAction_(requestId, 'إعادة إرسال للطبيب بعد الرفض', user.name);
  });
  if (note) addComment_(user, requestId, note);
  const resentMail = approvalMail_(Object.assign({}, req, { nurse: user.name }), itemsOf_(requestId).map(function (r) { return { name: str_(r.ItemName), qty: r.RequestedQty }; }), { resent: true, note: note, branch: req.approver === 'branch' });
  nk_('approval'); (req.approver === 'branch' ? branchManagers_(req.branch) : [doctorAccounts_()[req.doctor] || req.doctor]).forEach(function (to) { notifyUser_(to, 'طلب مُعاد لمراجعتك - ' + requestId + ' · Sent back for your review', resentMail); });
  return true;
}

/** الممرضة تلغي طلبها المرفوع بالغلط — فقط وهو عند «مراجعة الطبيب» أو «جديد» (قبل أن يبدأ فيه التموين) */
/** الطلب ما زال بيد الممرضة: طلبها، وعند «مراجعة الطبيب» أو «جديد»، ولم يبدأ فيه التموين (لا شحنات ولا حالة صنف) */
function nurseOwnedItems_(user, f, requestId) {
  if (str_(f.row.Nurse) !== user.name) throw new Error('ERR_FORBIDDEN');
  const from = str_(f.row.Status) || ST.NEW;
  if ([ST.REVIEW, ST.NEW].indexOf(from) === -1) throw new Error('ERR_WITHDRAW_REVIEW_ONLY');
  const its = freshTable_('RequestItems');
  const mine = its.rows.filter(function (r) { return str_(r.RequestID) === requestId; });
  if (shipState_(mapRequest_(f.row), mine).ships.length || mine.some(function (r) { return str_(r.ItemStatus); })) throw new Error('ERR_WITHDRAW_REVIEW_ONLY');
  return { from: from, table: its, rows: mine };
}
function clearRequestDupKey_(user, f, rows) {
  const req = mapRequest_(f.row);
  const items = rows.map(function (r) { return { name: str_(r.ItemName), qty: Math.floor(num_(r.RequestedQty)) }; });
  CacheService.getScriptCache().remove(requestDupKey_(user.name, req.clinic, req.branch, req.doctor, str_(f.row.Type), items));
}

/**
 * الممرضة تعدّل أصناف طلبها بنفس شروط الإلغاء: تغيير الكمية، أو 0 = حذف الصنف من الطلب.
 * qtys = [{ item, qty }]. لا يُحذف كل شيء (لذلك «إلغاء الطلب»).
 */
function editRequestItems_(user, requestId, qtys) {
  requestId = str_(requestId);
  guardSee_(user, requestId);
  if (!Array.isArray(qtys) || !qtys.length) throw new Error('ERR_REQUIRED');
  const want = {};
  qtys.forEach(function (x) {
    const q = Math.floor(Number(x && x.qty));
    if (!(q >= 0 && q <= 100000) || String(x.qty).trim() === '') throw new Error('ERR_BAD_QTY');
    want[str_(x && x.item)] = q;
  });
  let changes = [];
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const own = nurseOwnedItems_(user, f, requestId);
    const ups = [], dels = [];
    own.rows.forEach(function (r) {
      const name = str_(r.ItemName), old = Math.floor(num_(r.RequestedQty));
      if (!(name in want) || want[name] === old) return;
      if (want[name] === 0) { dels.push(r); changes.push('حذف ' + name + ' (' + old + ')'); }
      else { ups.push({ row: r, obj: { RequestedQty: want[name] } }); changes.push(name + ': ' + old + ' ← ' + want[name]); }
    });
    if (!changes.length) return;
    if (dels.length === own.rows.length) throw new Error('ERR_ALL_ZERO');
    const reqRow = f.row;
    checkItemMinQty_(own.rows.filter(function (r) { return str_(r.ItemName) in want && want[str_(r.ItemName)] > 0; }).map(function (r) { return { name: str_(r.ItemName), qty: want[str_(r.ItemName)] }; }));
    if (str_(reqRow.Type) === 'شهري' && str_(reqRow.Doctor)) {
      checkItemMonthLimits_(str_(reqRow.Doctor), own.rows.filter(function (r) { return str_(r.ItemName) in want && want[str_(r.ItemName)] > 0; }).map(function (r) { return { name: str_(r.ItemName), qty: want[str_(r.ItemName)] }; }), requestId);
    }
    clearRequestDupKey_(user, f, own.rows);
    if (ups.length) setMany_(own.table, ups);
    dels.sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { sheet_('RequestItems').deleteRow(r._row); });
    if (dels.length) markDirty_('RequestItems');
    delete MEMO_.sitems;
    logAction_(requestId, 'عدّلت الممرضة الأصناف: ' + changes.join('، '), user.name);
    append_('Comments', { Timestamp: new Date(), RequestID: requestId, Author: user.name, Role: user.role, Message: '✏️ عدّلت الأصناف: ' + changes.join('، ') });
  });
  return { changed: changes.length };
}

function withdrawRequest_(user, requestId, reason) {
  requestId = str_(requestId);
  reason = clean_(reason, 500) || 'رُفع بالغلط';
  guardSee_(user, requestId);
  let req;
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const own = nurseOwnedItems_(user, f, requestId), from = own.from;
    const now = new Date();
    setCells_(f.t, f.row, { Status: ST.CANCELLED, CancelReason: reason, CancelledAt: now, CancelledBy: user.name });
    logAction_(requestId, 'ألغت الممرضة الطلب (' + from + ' ← ' + ST.CANCELLED + ') — السبب: ' + reason, user.name);
    append_('Comments', { Timestamp: now, RequestID: requestId, Author: user.name, Role: user.role, Message: '⛔ ألغت الممرضة الطلب — السبب: ' + reason });
    req = mapRequest_(f.row);
    // حتى تقدر ترفع نفس الطلب فوراً بعد إلغائه (لا يرجع لها الطلب الملغي كـ«مكرر»)
    clearRequestDupKey_(user, f, own.rows);
  });
  // الطبيب لا يصله إيميل هنا: يختفي الطلب من «بانتظار اعتمادك» في صفحته مع سبب الإلغاء
  return true;
}

/**
 * استلام شحنة واحدة وتوقيعها. عند استلام آخر شحنة (وكل الأصناف مُرسلة) يكتمل الطلب
 * ويُحفظ إيصال موحّد يجمع كل الشحنات وتواقيعها (يرسمه المتصفح بـ mergedReceiptDataUrl).
 */
function receiveShipment_(user, requestId, batch, receivedItems, receiverName, signatureDataUrl, receiptDataUrl, mergedReceiptDataUrl) {
  // اسم المستلم هو صاحب الحساب المسجّل دخوله فقط — لا يُقبل اسم حر من الواجهة
  receiverName = clean_(user.name, 120);
  batch = Math.floor(Number(batch)) || 0;
  // فحص مبدئي سريع من الكاش؛ التحقق النهائي يتم داخل القفل على بيانات الشيت الحية
  const pre = cachedRead_(function () {
    const g = guardSee_(user, requestId);
    const st = shipState_(g.req, itemsOf_(requestId));
    pendingShip_(g.req, st, batch);
    return st;
  });
  const lastOne = pre.allDispatched && pre.pending === 1;
  // A nurse files a claim; only procurement can finalize it. Support older clients too.
  const rejects = {}, preShip = pre.ships.filter(function (g) { return g.batch === batch; })[0];
  const replacementSignatureRequired = preShip.items.some(function (it) { return !!it.returnId; });
  if (replacementSignatureRequired && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(signatureDataUrl || ''))) throw new Error('ERR_SIGNATURE_REQUIRED');
  receivedItems = (receivedItems || []).map(function (source) {
    const it = Object.assign({}, source); if (!it.reject) return it;
    const reason = clean_(it.reject.reason, 500); if (!reason) throw new Error('ERR_REASON_REQUIRED');
    const sent = preShip.items.filter(function (x) { return x.item === str_(it.name); })[0]; if (!sent) throw new Error('ERR_NOT_FOUND');
    rejects[str_(it.name)] = { reason: reason, photo: it.reject.photo || '' };
    it.qty = Number(sent.qty); it.returnItem = { kind: 'reject', qty: Number(sent.qty), reason: reason }; delete it.reject; return it;
  });

  const tag = requestId + '-S' + batch;
  Object.keys(rejects).forEach(function (n, i) {
    try { if (rejects[n].photo) rejects[n].url = saveImage_(tag + '-reject-' + (i + 1), rejects[n].photo).url; } catch (e) { console.error(e); rejects[n].url = ''; }
    delete rejects[n].photo;
  });
  let sig = { url: '', id: '' }, receiptUrl = '', mergedUrl = '';
  try { if (signatureDataUrl) sig = saveImage_(tag + '-signature', signatureDataUrl); } catch (e) { console.error(e); }
  if (replacementSignatureRequired && !sig.id) throw new Error('ERR_SIGNATURE_REQUIRED');
  try { if (receiptDataUrl) receiptUrl = saveImage_(tag + '-receipt', receiptDataUrl).url; } catch (e) { console.error(e); }
  try { if (lastOne && mergedReceiptDataUrl) mergedUrl = saveImage_(requestId + '-receipt-all', mergedReceiptDataUrl).url; } catch (e) { console.error(e); }

  let res, shortIssues = [];
  withLock_(function () {
    resetMemo_();
    const f = findRequest_(requestId);
    const req = mapRequest_(f.row);
    const ri = tableWithCols_('RequestItems');
    const rows = ri.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const ship = pendingShip_(req, shipState_(req, rows), batch);
    const returnRows = [], returnSeen = {}, receiptNames = {};
    (receivedItems || []).forEach(function (x) { const n = str_(x && x.name); if (receiptNames[n]) throw new Error('ERR_CONFLICT'); receiptNames[n] = true; });
    (receivedItems || []).forEach(function (x) { if (!x || !x.returnItem) return; if (returnSeen[str_(x.name)]) throw new Error('ERR_CONFLICT'); returnSeen[str_(x.name)] = true; if (x.reject) throw new Error('ERR_CONFLICT'); const sent = ship.items.filter(function (it) { return it.item === str_(x.name); })[0]; const q = Number(x.qty); if (!sent || !Number.isInteger(q) || q < 0 || q > Number(sent.qty === undefined ? sent.target : sent.qty)) throw new Error('ERR_BAD_QTY'); const raw = rows.filter(function (r) { return str_(r.ItemName) === str_(x.name); })[0]; returnRows.push(returnRow_(user, req, { item: x.name, qty: x.returnItem.qty, reason: x.returnItem.reason, kind: x.returnItem.kind || 'return', batch: batch, clientKey: 'receipt:' + req.id + ':' + batch + ':' + x.name }, grossReceivedQty_(raw) + q)); });
    const now = new Date();
    append_('Shipments', {
      RequestID: req.id, Batch: batch, ReceivedAt: now, ReceiverName: receiverName, ReceivedBy: user.name,
      SignatureURL: sig.url, SignatureFileID: sig.id, ReceiptURL: receiptUrl
    });
    delete MEMO_.rcpt;
    const inShip = {};
    ship.items.forEach(function (it) { inShip[it.item] = true; });
    const qty = {};
    (receivedItems || []).forEach(function (it) {
      const n = str_(it && it.name);
      if (inShip[n]) qty[n] = Math.max(0, Math.floor(Number(it.qty) || 0));
    });
    // المستلم فعلياً لكل صنف داخل هذه الشحنة، ثم مجموعه على الصنف في RequestItems
    const si = read_('ShipmentItems');
    const siRows = si.rows.filter(function (r) { return str_(r.RequestID) === req.id && Number(r.Batch) === batch && str_(r.ItemName) in qty; });
    setMany_(si, siRows.map(function (r) {
      const n = str_(r.ItemName), rj = rejects[n];
      return { row: r, obj: { ReceivedQty: qty[n] } };
    }));
    delete MEMO_.sitems;
    const withSi = {}, rcvPrices = receivePrices_();
    siRows.forEach(function (r) { withSi[str_(r.ItemName)] = true; });
    const allSi = si.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    setMany_(ri, rows.filter(function (r) { return str_(r.ItemName) in qty; }).map(function (r) {
      const n = str_(r.ItemName);
      if (!withSi[n]) return { row: r, obj: stampPrice_(r, { ReceivedQty: qty[n] }, rcvPrices) }; // صنف قديم أُرسل كاملاً
      const total = allSi.filter(function (x) { return str_(x.ItemName) === n && x.ReceivedQty !== '' && x.ReceivedQty !== null; })
        .reduce(function (a, x) { return a + (Number(x.ReceivedQty) || 0); }, 0);
      return { row: r, obj: stampPrice_(r, { ReceivedQty: total }, rcvPrices) };
    }));
    returnRows.forEach(function (r) { if (rejects[r.ItemName]) r.Photo = rejects[r.ItemName].url || ''; append_('RequestReturns', r); logAction_(req.id, 'طلب إعادة للتموين عند الاستلام: ' + r.Qty + ' × ' + r.ItemName, user.name); });
    logAction_(req.id, 'استلام الشحنة ' + batch + ' وتوقيعها (' + ship.items.length + ' صنف)', receiverName + ' (' + user.name + ')');
    const rjNames = Object.keys(rejects).filter(function (n) { return inShip[n]; });
    if (rjNames.length) {
      const msg = 'طلبت الممرضة مراجعة رفض عند استلام الشحنة ' + batch + ': ' + rjNames.map(function (n) { return n + ' (' + rejects[n].reason + ')'; }).join('، ');
      append_('Comments', { Timestamp: now, RequestID: req.id, Author: user.name, Role: user.role, Message: msg });
      logAction_(req.id, msg, user.name);
      res = { rejected: [], pendingIssues: rjNames, req: req };
    }
    try { unloadBox_(req.id, batch, user.name, 'استلام الممرضة'); } catch (e) { console.error('unloadBox_', e); }
    shortIssues = receiptShortIssues_(req, ship, qty, rejects, user);

    const after = shipState_(req, rows);
    const complete = after.allDispatched && after.pending === 0;
    if (complete) {
      const names = [];
      after.ships.forEach(function (s) { if (s.receiver && names.indexOf(s.receiver) === -1) names.push(s.receiver); });
      setCells_(f.t, f.row, {
        Status: ST.RECEIVED, ReceivedAt: now, ReceiverName: names.join('، '),
        SignatureURL: sig.url, ReceiptURL: mergedUrl || receiptUrl
      });
      logAction_(req.id, 'اكتمل استلام الطلب (' + after.ships.length + ' شحنة)' + (mergedUrl ? ' — إيصال موحّد بكل التواقيع' : ''), user.name);
    }
    res = {
      rejected: [], pendingIssues: returnRows.map(function (r) { return { id: r.ReturnID, item: r.ItemName, qty: r.Qty, kind: r.Kind, reason: r.Reason }; }), _req: req, _items: after.items,
      complete: complete, batch: batch, pendingShipments: after.pending, notDispatched: after.total - after.dispatched, remainingQty: after.remainingQty,
      receiptUrl: receiptUrl, signatureUrl: sig.url, mergedReceiptUrl: complete ? (mergedUrl || receiptUrl) : ''
    };
  });
  // التموين والطبيب يعرفون فوراً بالصنف المرفوض وسببه
  const r0 = res._req;
  if (shortIssues.length) riAlert_(r0, shortIssues, 'receipt'); // المستلم أقل من المرسل: إشعار للمالية
  const rjLines = function (ar) { return (res.pendingIssues || []).map(function (x) { return x.item + ' ×' + x.qty + ': ' + x.reason; }); };
  if ((res.pendingIssues || []).length) {
    nk_('receipt_reject'); notifyProcurement_(r0.department, 'طلب رفض أو استرجاع بانتظار التموين - ' + requestId + ' · Item rejected at receipt', mailMsg_({ order: ['ar', 'en'], id: requestId, req: r0, step: 5, urgent: true,
      ar: { title: 'طلب رفض أو استرجاع بانتظار اعتمادك', lead: 'الشحنة ' + batch + ' — ' + user.name + ' طلبت مراجعة الأصناف التالية:', action: 'راجع السبب والصورة وعالج الصنف (بديل أو إرسال صحيح).', btn: 'افتح في التموين', lines: rjLines(true) },
      en: { title: 'The nurse rejected an item at receipt', lead: 'Shipment ' + batch + ': ' + user.name + ' checked it and rejected:', action: 'Check the reason and photo, then sort the item out (substitute or correct item).', btn: 'Open in procurement', lines: rjLines(false) } }));
  }
  // للمتابعة: التموين (قسم الطلب) ومدير الفرع — تم الاستلام بتوقيع الممرضة
  nk_('received_watch');
  const rcvMail = mailMsg_({ order: ['ar', 'en'], id: requestId, req: r0, step: 5,
    ar: { title: res.complete ? 'تم استلام الطلب كاملاً' : 'تم استلام الشحنة ' + batch, lead: user.name + ' استلمت ' + (res.complete ? 'الطلب' : 'الشحنة ' + batch) + ' ووقّعت' + (r0.branch ? ' — فرع ' + r0.branch : '') + '.',
      btn: 'افتح الطلب', foot: 'وصلك هذا للمتابعة (التموين / إدارة الفرع). لا يحتاج منك إجراء.' },
    en: { title: res.complete ? 'The request was fully received' : 'Shipment ' + batch + ' was received', lead: user.name + ' received ' + (res.complete ? 'the request' : 'shipment ' + batch) + ' and signed' + (r0.branch ? ' (' + r0.branch + ' branch)' : '') + '.',
      btn: 'Open request', foot: 'Sent for follow-up (procurement / branch management). No action needed.' } });
  const rcvSubject = (res.complete ? 'تم استلام الطلب ' : 'تم استلام شحنة من الطلب ') + requestId + ' · Received';
  notifyProcurement_(r0.department, rcvSubject, rcvMail);
  nk_('received_watch'); notifyNames_(branchManagers_(r0.branch), rcvSubject, rcvMail);
  // الطبيب: آخر مرحلة — استلمت الممرضة الطلب كاملاً ووقّعت (مع ما رُفض عند الاستلام إن وُجد)
  if (res.complete && r0.doctor && doctorAccounts_()[r0.doctor]) {
    const its = res._items.filter(function (i) { return i.target > 0 || (i.rcvRejects || []).length; });
    const rjAll = [];
    res._items.forEach(function (i) { (i.rcvRejects || []).forEach(function (x) { rjAll.push([i.item, x.reason]); }); });
    nk_('received'); notifyUser_(doctorAccounts_()[r0.doctor], 'استلمت الممرضة طلبك - ' + requestId + ' · Your request was received', mailMsg_({ order: ['ar', 'en'], id: requestId, req: r0, step: 5,
      ar: { title: 'استُلم طلبك بتوقيع الممرضة', lead: user.name + ' فحصت الشحنات ووقّعت الاستلام — اكتمل الطلب.', btn: 'افتح الطلب',
        lines: rjAll.map(function (x) { return 'مرفوض عند الاستلام: ' + x[0] + ' (' + x[1] + ')'; }).concat(res.mergedReceiptUrl ? ['الإيصال: ' + res.mergedReceiptUrl] : []),
        foot: 'وصلك هذا الإيميل لأن الطلب باسمك. لا يحتاج منك أي إجراء.' },
      en: { title: 'Your request was received and signed', lead: user.name + ' checked the shipments and signed for them. The request is complete.', btn: 'Open request',
        lines: rjAll.map(function (x) { return 'Rejected at receipt: ' + x[0] + ' (' + x[1] + ')'; }).concat(res.mergedReceiptUrl ? ['Receipt: ' + res.mergedReceiptUrl] : []),
        foot: 'You received this because the request is in your name. No action needed.' },
      items: mailItems_(its, [['المعتمد', 'Approved', function (i) { return i.target; }], ['المستلم', 'Received', function (i) { return i.receivedQty === '' || i.receivedQty === null || i.receivedQty === undefined ? '—' : i.receivedQty; }]]) }));
  }
  delete res._req; delete res._items;
  return res;
}

function pendingShip_(req, st, batch) {
  if (req.status === ST.RECEIVED) throw new Error('ERR_BAD_TRANSITION');
  const ship = st.ships.filter(function (s) { return s.batch === batch; })[0];
  if (!ship) throw new Error('ERR_NOT_FOUND');
  if (ship.received) throw new Error('ERR_ALREADY_RECEIVED');
  return ship;
}

/** تواقيع الشحنات المستلمة (data URL) لرسم الإيصال الموحّد في المتصفح */
function getShipmentSignatures_(user, requestId) {
  const g = guardSee_(user, requestId);
  const rec = receiptsIndex_()[g.req.id] || {};
  return Object.keys(rec).map(Number).sort(function (a, b) { return a - b; }).map(function (b) {
    const id = str_(rec[b].SignatureFileID) || signatureId_(rec[b].SignatureURL);
    let data = '';
    if (id) {
      try { data = 'data:image/png;base64,' + Utilities.base64Encode(DriveApp.getFileById(id).getBlob().getBytes()); } catch (e) { console.error(e); }
    }
    return { batch: b, dataUrl: data };
  });
}

/** مجلد التواقيع — معرّفه محفوظ في الكاش بدل البحث عنه بالاسم في كل حفظ */
function signaturesFolder_() {
  const cache = cache_();
  const id = cache.get('folder:signatures');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* حُذف؟ نبحث من جديد */ } }
  const folderName = 'ApexCare-Signatures';
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
  try { cache.put('folder:signatures', folder.getId(), 21600); } catch (e) { /* تجاهل */ }
  return folder;
}

/** يحفظ صورة PNG في Drive ويعيد { url, id } */
function saveImage_(fileName, dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw new Error('ERR_BAD_IMAGE');
  if (m[1].length > 4 * 1024 * 1024) throw new Error('ERR_BAD_IMAGE');
  const folder = signaturesFolder_();
  const blob = Utilities.newBlob(Utilities.base64Decode(m[1]), 'image/png', fileName + '.png');
  const file = folder.createFile(blob);
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { /* سياسة النطاق قد تمنع */ }
  return { url: file.getUrl(), id: file.getId() };
}

/* =====================================================================
 *  تفاصيل الطلب ومؤشرات الأداء
 * ===================================================================== */

/* Request returns: physical receipt is independent of the original delivery. */
function submitUnshippedRefusal_(user, requestId, items, note, payload) {
  note=clean_(note,500);if(!note)throw new Error('ERR_REASON_REQUIRED');
  return withLock_(function(){
    resetMemo_();const g=guardSee_(user,requestId),req=g.req;if(!returnScope_(user,req))throw new Error('ERR_FORBIDDEN');if(isOff_(req.status)||req.status===ST.RECEIVED)throw new Error('ERR_BAD_TRANSITION');
    const st=shipState_(req,itemsOf_(req.id)),existing=read_('RequestReturns').rows,planned=[],seen={};
    (items||[]).forEach(function(input){const name=str_(typeof input==='string'?input:input.item);if(seen[name])return;seen[name]=true;const it=st.items.filter(function(x){return x.item===name;})[0];if(!it)throw new Error('ERR_NOT_FOUND');if(!it.remainingQty)throw new Error('ERR_ITEM_SENT');const q=typeof input==='object'&&input.qty!==undefined?Number(input.qty):it.remainingQty;if(!Number.isInteger(q)||q<1||q>it.remainingQty)throw new Error('ERR_RETURN_QTY');
      const key=payload&&payload.clientKey||'unshipped:'+req.id+':'+name+':'+it.target+':'+it.sentQty,dup=existing.filter(function(r){return str_(r.ClientKey)===key;})[0];if(dup){if(str_(dup.RequestID)!==req.id||str_(dup.ItemName)!==name||Number(dup.Qty)!==q||str_(dup.Reason)!==note)throw new Error('ERR_CONFLICT');return;}
      const held=existing.filter(function(r){return str_(r.RequestID)===req.id&&str_(r.ItemName)===name&&str_(r.Source)==='undispatched'&&str_(r.Status)==='pending';}).reduce(function(a,r){return a+Number(r.Qty);},0);if(q+held>it.remainingQty)throw new Error('ERR_RETURN_QTY');
      planned.push({ReturnID:'RTN-'+Utilities.getUuid(),ClientKey:key,RequestID:req.id,ItemName:name,Qty:q,Batch:'',Kind:'reject',Source:'undispatched',Reason:note,CreatedAt:new Date(),CreatedBy:user.name,ReturnDate:riyadh_(Date.now()).slice(0,10),Backdated:false,Status:'pending'});
    });if(!Object.keys(seen).length)throw new Error('ERR_NO_ITEMS');planned.forEach(function(r){append_('RequestReturns',r);logAction_(req.id,'طلب رفض قبل الإرسال بانتظار التموين: '+r.ItemName+' ×'+r.Qty+' — '+note,user.name);});return{changed:planned.length,pending:true};
  });
}

function returnHistoryOpen_() { return isYes_(getSetting_('ReturnHistoryEnabled', 'لا')); }
function returnScope_(user, req) { return canSee_(user, req) && inScope_(req.branch) && (user.screen !== 'procurement' || deptMatch_(userDept_(user), req.department)); }
function returnQtyIndex_() {
  if (MEMO_.returnQty) return MEMO_.returnQty;
  const out = {};
  read_('RequestReturns').rows.forEach(function (r) { if (str_(r.Status) === 'received' && str_(r.Source) !== 'undispatched') { const k = str_(r.RequestID) + '|' + str_(r.ItemName); out[k] = (out[k] || 0) + Number(r.Qty); } });
  return (MEMO_.returnQty = out);
}
function grossReceivedQty_(r) { const n = num_(r.ReceivedQty); return isNaN(n) ? 0 : Math.max(0, Math.min(100000, Math.floor(n))); }
function returnedQty_(r) { return Math.min(grossReceivedQty_(r), returnQtyIndex_()[str_(r.RequestID) + '|' + str_(r.ItemName)] || 0); }
function guardNoReturns_(id, item) { if (read_('RequestReturns').rows.some(function (r) { return str_(r.RequestID) === str_(id) && (!item || str_(r.ItemName) === str_(item)) && /^(pending|received)$/.test(str_(r.Status)); })) throw new Error('ERR_RETURN_LOCKED'); }
function returnRow_(user, req, p, gross) {
  p = p || {}; const item = clean_(p.item, 250), q = Number(p.qty), reason = clean_(p.reason, 500), key = clean_(p.clientKey, 300);
  if (!item || !key || !reason) throw new Error('ERR_REQUIRED');
  if (p.kind && p.kind !== 'reject' && p.kind !== 'return') throw new Error('ERR_BAD_TRANSITION');
  if (!Number.isInteger(q) || q < 1 || q > 100000) throw new Error('ERR_BAD_QTY');
  if (isOff_(req.status)) throw new Error('ERR_BAD_TRANSITION');
  const c = getCatalog_(true).filter(function (x) { return x.name === item; })[0];
  if (!c || c.asset) throw new Error('ERR_RETURN_CONSUMABLE');
  const row = itemsOf_(req.id).filter(function (r) { return str_(r.ItemName) === item; })[0]; if (!row) throw new Error('ERR_NOT_FOUND');
  const today = riyadh_(Date.now()).slice(0, 10), date = str_(p.date) || today;
  const parsed = parseDay_(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !parsed || riyadh_(parsed.getTime()).slice(0, 10) !== date || date > today || date < ymdStr_(req.date)) throw new Error('ERR_BAD_DATE');
  if (date < today && !returnHistoryOpen_()) throw new Error('ERR_RETURN_HISTORY_CLOSED');
  const reserved = read_('RequestReturns').rows.filter(function (r) { return str_(r.RequestID) === req.id && str_(r.ItemName) === item && str_(r.Source) !== 'undispatched' && /^(pending|received)$/.test(str_(r.Status)); }).reduce(function (a, r) { return a + Number(r.Qty); }, 0);
  if (q + reserved > (gross === undefined ? grossReceivedQty_(row) : gross)) throw new Error('ERR_RETURN_QTY');
  if (gross === undefined && Number(p.batch)) { const ship = shipState_(req, itemsOf_(req.id)).ships.filter(function (g) { return g.batch === Number(p.batch) && g.received; })[0]; const line = ship && ship.items.filter(function (it) { return it.item === item; })[0]; if (!line) throw new Error('ERR_NOT_FOUND'); const held = read_('RequestReturns').rows.filter(function (r) { return str_(r.RequestID) === req.id && str_(r.ItemName) === item && Number(r.Batch) === Number(p.batch) && str_(r.Source) !== 'undispatched' && /^(pending|received)$/.test(str_(r.Status)); }).reduce(function (a, r) { return a + Number(r.Qty); }, 0); if (q + held > Number(line.receivedQty || 0)) throw new Error('ERR_RETURN_QTY'); }
  return { ReturnID: 'RTN-' + Utilities.getUuid(), ClientKey: key, RequestID: req.id, ItemName: item, Qty: q, Batch: Number(p.batch) || '', Reason: reason,
    CreatedAt: new Date(), CreatedBy: user.name, ReturnDate: date, Backdated: date < today, Kind: p.kind === 'reject' ? 'reject' : 'return', Photo: '', Status: 'pending', ReceivedAt: '', ReceivedBy: '', Note: '' };
}
function getRequestReturns_(user, requestId) {
  const reqs = {}; requestRows_().map(mapRequest_).forEach(function (r) { if (returnScope_(user, r)) reqs[r.id] = r; });
  const prices = catalogPrices_();
  return read_('RequestReturns').rows.filter(function (r) { return reqs[str_(r.RequestID)] && (!requestId || str_(r.RequestID) === str_(requestId)); }).map(function (r) {
    const req = reqs[str_(r.RequestID)], out = { id: str_(r.ReturnID), request: req.id, item: str_(r.ItemName), qty: Number(r.Qty), batch: Number(r.Batch) || 0,
      source: str_(r.Source), kind: str_(r.Kind) || 'return', photo: str_(r.Photo), reason: str_(r.Reason), date: ymdStr_(r.ReturnDate), backdated: isYes_(r.Backdated), status: str_(r.Status), createdAt: r.CreatedAt, createdBy: str_(r.CreatedBy),
      substitutes: itemsOf_(req.id).filter(function (it) { return str_(it.ReturnID) === str_(r.ReturnID); }).map(function (it) { return { item: str_(it.ItemName), qty: Number(it.RequestedQty), status: str_(it.SubStatus), note: str_(it.SubNote), by: str_(it.SubBy), receivedQty: grossReceivedQty_(it), batch: Number(it.DispatchBatch) || 0, originalBatch: Number(it.OriginalBatch) || 0 }; }),
      receivedAt: r.ReceivedAt, receivedBy: str_(r.ReceivedBy), note: str_(r.Note), doctor: req.doctor, clinic: req.clinic, branch: req.branch };
    if (priceVisible_()) { const line = itemsOf_(req.id).filter(function (it) { return str_(it.ItemName) === out.item; })[0]; out.unitPrice = unitPrice_(line, prices[out.item.toLowerCase()] || 0); out.value = round2_(out.qty * out.unitPrice); }
    return out;
  }).sort(function (a, b) { return toMs_(b.createdAt) - toMs_(a.createdAt); });
}
function createRequestReturn_(user, requestId, p) {
  if (p && p.source === 'undispatched') { if (p.kind !== 'reject') throw new Error('ERR_BAD_TRANSITION'); return submitUnshippedRefusal_(user, requestId, [{item:p.item,qty:p.qty}], p.reason, p); }
  return withLock_(function () {
    resetMemo_(); const req = guardSee_(user, requestId).req; if (!returnScope_(user, req)) throw new Error('ERR_FORBIDDEN');
    const existing = read_('RequestReturns').rows.filter(function (r) { return str_(r.ClientKey) === str_(p && p.clientKey); })[0];
    if (existing) { if (str_(existing.CreatedBy) !== user.name || str_(existing.RequestID) !== req.id || str_(existing.ItemName) !== str_(p.item) || Number(existing.Qty) !== Number(p.qty) || str_(existing.Reason) !== str_(p.reason).trim() || (str_(existing.Kind) || 'return') !== (p.kind || 'return')) throw new Error('ERR_CONFLICT'); return { id: existing.ReturnID, duplicate: true }; }
    const row = returnRow_(user, req, p); if (!row.Batch) { const parts = shipState_(req, itemsOf_(req.id)).items.filter(function (it) { return it.item === row.ItemName; })[0]; row.Batch = parts && parts.batch || ''; } append_('RequestReturns', row); logAction_(req.id, 'طلب إرجاع ' + row.Qty + ' × ' + row.ItemName + ' — ' + row.Reason, user.name);
    return { id: row.ReturnID };
  });
}
function receiveRequestReturn_(user, id, decision, note) {
  return withLock_(function () {
    resetMemo_(); const t = read_('RequestReturns'), row = t.rows.filter(function (r) { return str_(r.ReturnID) === str_(id); })[0]; if (!row) throw new Error('ERR_NOT_FOUND');
    const g=guardSee_(user,str_(row.RequestID)),req=g.req; if (!returnScope_(user, req)) throw new Error('ERR_FORBIDDEN');
    if (decision !== 'received' && decision !== 'rejected') throw new Error('ERR_BAD_TRANSITION');
    if (str_(row.Status) === decision) return { id: id, duplicate: true };
    if (str_(row.Status) !== 'pending') throw new Error('ERR_CONFLICT');
    note = clean_(note, 500); if (decision === 'rejected' && !note) throw new Error('ERR_REASON_REQUIRED');
    if (decision === 'received' && str_(row.Source) === 'undispatched') {
      if (isOff_(req.status)) throw new Error('ERR_BAD_TRANSITION');
      const ri=read_('RequestItems'),raw=ri.rows.filter(function(r){return str_(r.RequestID)===req.id&&str_(r.ItemName)===str_(row.ItemName);})[0],live=shipState_(req,itemsOf_(req.id)).items.filter(function(it){return it.item===str_(row.ItemName);})[0];
      if(!raw||!live||Number(row.Qty)>live.remainingQty)throw new Error('ERR_RETURN_QTY');
      const next=live.target-Number(row.Qty),up={ApprovedQty:next};if(next===live.sentQty){up.RejectAt=new Date();up.RejectBy=user.name;up.RejectNote=str_(row.Reason);up.RejectQty=raw.ApprovedQty;}
      setCells_(ri,raw,up);const after=shipState_(req,itemsOf_(req.id));
      if(!after.sentQty&&!after.remainingQty)setCells_(g.f.t,g.f.row,{Status:ST.CANCELLED,CancelledAt:new Date(),CancelledBy:user.name,CancelReason:'اعتماد رفض الأصناف'});
      else settleRequest_(g.f,str_(g.f.row.Status),user,'اعتماد طلب رفض الممرضة قبل الإرسال');
    } else if (decision === 'received') { const it = itemsOf_(req.id).filter(function (r) { return str_(r.ItemName) === str_(row.ItemName); })[0]; if (!it || returnedQty_(it) + Number(row.Qty) > grossReceivedQty_(it)) throw new Error('ERR_RETURN_QTY'); }
    setCells_(t, row, { Status: decision, ReceivedAt: new Date(), ReceivedBy: user.name, Note: note }); delete MEMO_.returnQty;
    logAction_(req.id, (decision === 'received' ? 'استلام مرتجع وخصم كميته من صافي الحساب: ' : 'رفض طلب مرتجع: ') + row.ReturnID + ' — ' + row.Qty + ' × ' + row.ItemName + (note ? ' — ' + note : ''), user.name);
    return { id: id, status: decision };
  });
}
function cancelRequestReturn_(user, id) {
  return withLock_(function () { resetMemo_(); const t = read_('RequestReturns'), row = t.rows.filter(function (r) { return str_(r.ReturnID) === str_(id); })[0]; if (!row) throw new Error('ERR_NOT_FOUND'); guardSee_(user, str_(row.RequestID));
    if (str_(row.CreatedBy) !== user.name || str_(row.Status) !== 'pending') throw new Error('ERR_CONFLICT'); setCells_(t, row, { Status: 'cancelled', Note: 'ألغته الممرضة', ReceivedAt: new Date(), ReceivedBy: user.name }); logAction_(str_(row.RequestID), 'إلغاء طلب مرتجع ' + id, user.name); return true; });
}

/** Preserve legacy signed delivery legs before reopening an order for a return replacement. */
function signatureId_(url) {
  const v = str_(url), local = /^\/files\/([A-Za-z0-9_-]+)(?:\?|$)/.exec(v), drive = /^https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/.exec(v);
  return local ? local[1] : drive ? drive[1] : '';
}
function preserveReceivedLegs_(req) {
  if (req.status !== ST.RECEIVED) return;
  const rows = itemsOf_(req.id), st = shipState_(req, rows), si = shipItemsIndex_()[req.id] || [], rec = receiptsIndex_()[req.id] || {};
  st.ships.filter(function (s) { return s.received; }).forEach(function (s) {
    s.items.forEach(function (it) {
      if (si.some(function (x) { return str_(x.ItemName) === it.item; })) return;
      append_('ShipmentItems', { RequestID: req.id, Batch: s.batch, ItemName: it.item, Qty: it.qty, DispatchedAt: s.sentAt || req.sentAt || req.date, DispatchedBy: '', ReceivedQty: it.receivedQty });
    });
    if (!rec[s.batch]) append_('Shipments', { RequestID: req.id, Batch: s.batch, ReceivedAt: s.receivedAt || req.receivedAt, ReceiverName: s.receiver || req.nurse, ReceivedBy: s.receiver || req.nurse, SignatureURL: s.signatureUrl, SignatureFileID: signatureId_(s.signatureUrl), ReceiptURL: s.receiptUrl });
  });
  delete MEMO_.sitems; delete MEMO_.rcpt;
}
/** Counts are separate from the original order status and never finalize a nurse's refusal. */
function nurseClaimCounts_(id) {
  if (!MEMO_.nurseClaims) {
    const out = {};
    read_('RequestReturns').rows.forEach(function (r) { const k = str_(r.RequestID), a = out[k] || (out[k] = { total: 0, pending: 0 }); a.total++; if (str_(r.Status) === 'pending') a.pending++; });
    read_('RequestItems').rows.forEach(function (r) { if (str_(r.ReturnID) && str_(r.SubStatus) === SUB_ST.PENDING) { const k = str_(r.RequestID), a = out[k] || (out[k] = { total: 0, pending: 0 }); a.pending++; } });
    MEMO_.nurseClaims = out;
  }
  return MEMO_.nurseClaims[str_(id)] || { total: 0, pending: 0 };
}
function proposeClaimSubstitute_(user, payload) {
  let result;
  withLock_(function () {
    resetMemo_();
    const claim = read_('RequestReturns').rows.filter(function (r) { return str_(r.ReturnID) === str_(payload.returnId); })[0]; if (!claim) throw new Error('ERR_NOT_FOUND');
    const g = guardSee_(user, str_(claim.RequestID)), req = g.req;
    if (!returnScope_(user, req)) throw new Error('ERR_FORBIDDEN');
    if (str_(claim.Status) !== 'received') throw new Error('ERR_CLAIM_APPROVAL_FIRST');
    if (isOff_(req.status) && !(str_(claim.Source) === 'undispatched' && str_(g.f.row.CancelReason) === 'اعتماد رفض الأصناف')) throw new Error('ERR_BAD_TRANSITION');
    if (payload.requestId && str_(payload.requestId) !== req.id) throw new Error('ERR_CONFLICT');
    const cat = getCatalog_(false), proposed = cat.filter(function (c) { return c.name.toLowerCase() === str_(payload.substitute).toLowerCase() && !c.asset && !c.freePending; })[0];
    if (!proposed) throw new Error('ERR_UNKNOWN_ITEM');
    if (proposed.name.toLowerCase() === str_(claim.ItemName).toLowerCase()) throw new Error('ERR_SUB_SAME');
    const t = read_('RequestItems'), rows = t.rows.filter(function (r) { return str_(r.RequestID) === req.id; });
    const previous = rows.filter(function (r) { return str_(r.ReturnID) === str_(claim.ReturnID); });
    if (previous.some(function (r) { return str_(r.SubStatus) === SUB_ST.PENDING || str_(r.SubStatus) === SUB_ST.OK; })) throw new Error('ERR_SUB_PENDING');
    const duplicate = rows.filter(function (r) { return str_(r.ItemName).toLowerCase() === proposed.name.toLowerCase(); })[0];
    if (duplicate && (str_(duplicate.ReturnID) !== str_(claim.ReturnID) || str_(duplicate.SubStatus) !== SUB_ST.NO || duplicate.DispatchedAt)) throw new Error('ERR_SUB_EXISTS');
    const qty = Number(payload.qty === undefined || payload.qty === '' ? claim.Qty : payload.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > Number(claim.Qty)) throw new Error('ERR_RETURN_QTY');
    if (req.doctor && !doctorHasAccount_(req.doctor)) throw new Error('ERR_NO_DOCTOR_ACCOUNT');
    const auto = !req.doctor, note = clean_(payload.note, 500), now = new Date();
    // Pending return substitutes must not become phantom legacy delivered items.
    const value = { RequestID: req.id, ItemName: proposed.name, RequestedQty: qty, ApprovedQty: auto ? qty : '', ReceivedQty: '', DispatchedAt: '', DispatchBatch: '', SubstituteOf: str_(claim.ItemName), SubStatus: auto ? SUB_ST.OK : SUB_ST.PENDING, SubNote: (str_(claim.Kind) === 'reject' ? 'رفض الصنف: ' : 'استرجاع الصنف: ') + str_(claim.Reason) + (note ? ' · اقتراح التموين: ' + note : ''), SubBy: user.name, SubAt: now, ReturnID: str_(claim.ReturnID), OriginalBatch: Number(claim.Batch) || 0 };
    if (auto) preserveReceivedLegs_(req);
    if (duplicate) setCells_(t, duplicate, value); else append_('RequestItems', value);
    if (auto && (req.status === ST.RECEIVED || isOff_(req.status))) setCells_(g.f.t, g.f.row, { Status: ST.PREP, ReceivedAt: '', CancelReason:'', CancelledAt:'', CancelledBy:'' });
    logAction_(req.id, 'اقتراح بديل لطلب ' + str_(claim.Kind || 'return') + ' ' + claim.ReturnID + ': ' + claim.ItemName + ' ← ' + proposed.name + ' ×' + qty + ' — ' + note, user.name);
    result = { status: auto ? SUB_ST.OK : SUB_ST.PENDING, req: req, item: proposed.name, qty: qty, auto: auto };
  });
  if (!result.auto) { nk_('substitute'); notifyUser_(doctorAccounts_()[result.req.doctor], 'بديل بعد رفض أو استرجاع بانتظار موافقتك - ' + result.req.id, mailMsg_({ id: result.req.id, req: result.req, step: 2, ar: { title: 'التموين يقترح بديلًا', lead: result.item + ' ×' + result.qty, action: 'راجع طلب الرفض أو الاسترجاع ووافق على البديل أو ارفضه. لن يُرسل البديل قبل موافقتك.', btn: 'افتح الطلب' }, en: { title: 'Replacement awaiting your approval', lead: result.item + ' ×' + result.qty, action: 'Review the return/refusal and decide. The replacement cannot ship before approval.', btn: 'Open request' } })); }
  return { status: result.status };
}

function getRequestDetail_(user, requestId) {
  const g = guardSee_(user, requestId);
  const req = g.req;
  const noteMap = {};
  itemNotes_(requestId).forEach(function (n) { (noteMap[n.item] = noteMap[n.item] || []).push(n); });
  const st = shipState_(req, itemsOf_(requestId));
  req.shipments = st.ships;
  Object.assign(req, arrivalOf_(req.id, st.ships));
  const names = itemNameStates_();
  req.items = st.items.map(function (it) {
    it.notes = noteMap[it.item] || [];
    it.note = it.notes.map(function (n) { return n.note; }).join(' · ');
    // للطباعة: الصنف الحر غير المعتمد لا يُطبع، والاسم البديل يُطبع باسم التموين
    const k = it.item.toLowerCase();
    if (names.free[k]) it.freeState = names.free[k];
    if (names.alias[k]) it.official = names.alias[k];
    return it;
  });
  req.returns = getRequestReturns_(user, requestId);
  const reqMap = {}; reqMap[req.id] = req;
  req.issues = read_('ReceiptIssues').rows.filter(function (r) { return str_(r.RequestID) === req.id; }).map(function (r) { return mapRcptIssue_(r, reqMap); });
  req.issueDays = riDays_();
  const sb = statusByIndex_()[req.id] || {};
  req.stageBy = sb; // كل حالة ومن غيّرها ومتى
  req.returnable = st.items.map(function (it) { const raw = itemsOf_(req.id).filter(function (r) { return str_(r.ItemName) === it.item; })[0]; const reserved = read_('RequestReturns').rows.filter(function (r) { return str_(r.RequestID) === req.id && str_(r.ItemName) === it.item && str_(r.Source) !== 'undispatched' && /^(pending|received)$/.test(str_(r.Status)); }).reduce(function (a, r) { return a + Number(r.Qty); }, 0); const c = getCatalog_(true).filter(function (c) { return c.name === it.item; })[0]; return { item: it.item, qty: c && !c.asset && raw ? Math.max(0, grossReceivedQty_(raw) - reserved) : 0 }; });
  req.returnable.forEach(function (entry) { entry.batches = st.ships.filter(function (g) { return g.received; }).map(function (g) { const line = g.items.filter(function (it) { return it.item === entry.item; })[0]; const held = read_('RequestReturns').rows.filter(function (r) { return str_(r.RequestID) === req.id && str_(r.ItemName) === entry.item && Number(r.Batch) === g.batch && str_(r.Source) !== 'undispatched' && /^(pending|received)$/.test(str_(r.Status)); }).reduce(function (a, r) { return a + Number(r.Qty); }, 0); return { batch: g.batch, qty: line ? Math.min(entry.qty, Math.max(0, Number(line.receivedQty || 0) - held)) : 0 }; }).filter(function (x) { return x.qty > 0; }); });
  req.comments = comments_(requestId);
  req.kpi = kpi_(req);
  req.reversals = read_('Reversals').rows.filter(function (r) { return str_(r.RequestID) === req.id; })
    .map(function (r) { return { time: r.Timestamp, user: str_(r.User), scope: str_(r.Scope), from: str_(r.From), to: str_(r.To), reason: str_(r.Reason) }; });
  return req;
}

/** أسماء الكتالوج غير الرسمية: { free: اسم → pending|rejected, alias: اسم بديل → اسم التموين } */
function itemNameStates_() {
  if (MEMO_.nameStates) return MEMO_.nameStates;
  const out = { free: {}, alias: {} };
  read_('ItemsCatalog').rows.forEach(function (r) {
    const n = str_(r.ItemName).toLowerCase(), st = str_(r.FreeStatus);
    if (!n) return;
    if (str_(r.AliasOf)) { if (st !== FREE_ST.NO) out.alias[n] = str_(r.AliasOf); return; }
    if (str_(r.Category) === FREE_CATEGORY_ && st !== FREE_ST.OK) out.free[n] = st === FREE_ST.NO ? 'rejected' : 'pending';
  });
  return (MEMO_.nameStates = out);
}

/** زمن كل مرحلة: بالساعات للطارئ، بالأيام للشهري */
function kpi_(req) {
  const hours = req.type === 'طارئ';
  const div = hours ? 36e5 : 864e5;
  function span(a, b) {
    const x = toMs_(a), y = toMs_(b);
    return x && y && y >= x ? round1_((y - x) / div) : null;
  }
  const approved = req.approvedAt || (req.status !== ST.REJECTED ? req.reviewedAt : '');
  return {
    unit: hours ? 'hours' : 'days',
    reviewTime: span(req.reviewAt || req.submittedAt, req.reviewedAt),
    approvalToPrep: span(approved || req.submittedAt, req.prepAt),
    vendorWait: span(req.vendorWaitAt, req.vendorReceivedAt),
    prepToSent: span(req.vendorReceivedAt || req.prepAt || approved, req.sentAt),
    sentToReceived: span(req.sentAt, req.receivedAt),
    totalCycle: span(req.submittedAt, req.receivedAt || req.sentAt)
  };
}

/* =====================================================================
 *  الملاحظات والشكاوى والتنبيهات
 * ===================================================================== */

function comments_(requestId) {
  return read_('Comments').rows.filter(function (r) { return str_(r.RequestID) === str_(requestId); })
    .map(function (r) { return { time: r.Timestamp, requestId: str_(r.RequestID), author: str_(r.Author), role: str_(r.Role), message: str_(r.Message) }; })
    .sort(function (a, b) { return toMs_(a.time) - toMs_(b.time); });
}

function getCommentsApi_(user, requestId) { guardSee_(user, requestId); return comments_(requestId); }

function addComment_(user, requestId, message) {
  // توافق مع الواجهة القديمة: addComment(id, author, role, message)
  if (arguments.length > 3) message = arguments[arguments.length - 1];
  message = clean_(message, 2000);
  guardSee_(user, requestId);
  if (message) append_('Comments', { Timestamp: new Date(), RequestID: str_(requestId), Author: user.name, Role: user.role, Message: message });
  return comments_(requestId);
}

function itemNotes_(requestId, itemName) {
  return read_('ItemNotes').rows.filter(function (r) {
    return str_(r.RequestID) === str_(requestId) && (itemName === undefined || str_(r.ItemName) === str_(itemName));
  }).map(function (r) {
    return { time: r.Timestamp, item: str_(r.ItemName), author: str_(r.Author), role: str_(r.Role), note: str_(r.Note) };
  }).sort(function (a, b) { return toMs_(a.time) - toMs_(b.time); });
}

function getItemNotesApi_(user, requestId, itemName) { guardSee_(user, requestId); return itemNotes_(requestId, itemName); }

function addItemNote_(user, requestId, itemName, note) {
  if (arguments.length > 4) note = arguments[arguments.length - 1];
  note = clean_(note, 1000);
  guardSee_(user, requestId);
  if (note) append_('ItemNotes', { Timestamp: new Date(), RequestID: str_(requestId), ItemName: str_(itemName), Author: user.name, Role: user.role, Note: note });
  return itemNotes_(requestId, itemName);
}

/** نفس البلاغ من نفس الشخص خلال دقائق = إعادة إرسال (انقطع الاتصال بعد وصول الأول): يُعاد الموجود بدل التكرار */
const RESEND_WINDOW_MS_ = 10 * 60 * 1000;
function recentSame_(name, pred, atField) {
  const now = Date.now();
  return freshTable_(name).rows.filter(function (r) { const at = toMs_(r[atField]); return at && now - at < RESEND_WINDOW_MS_ && pred(r); }).pop();
}
function addComplaint_(user, requestId, type, message) {
  if (arguments.length > 4) { type = arguments[arguments.length - 2]; message = arguments[arguments.length - 1]; }
  type = COMPLAINT_TYPES.indexOf(str_(type)) !== -1 ? str_(type) : 'أخرى';
  message = clean_(message, 2000);
  if (!message) throw new Error('ERR_REQUIRED');
  guardSee_(user, requestId);
  let dup = false;
  const id = withLock_(function () {
    const same = recentSame_('Complaints', function (r) { return str_(r.Author) === user.name && str_(r.RequestID) === str_(requestId) && str_(r.Type) === type && str_(r.Message) === message; }, 'Timestamp');
    if (same) { dup = true; return str_(same.ComplaintID); }
    const nid = 'CMP-' + Utilities.formatDate(new Date(), TZ, 'yyMMddHHmmss') + '-' + Math.floor(Math.random() * 900 + 100);
    append_('Complaints', {
      ComplaintID: nid, Timestamp: new Date(), RequestID: str_(requestId), Author: user.name,
      Role: user.role, Type: type, Message: message, Resolved: false
    });
    return nid;
  });
  if (dup) return true; // أُرسل من قبل: لا نسخة ثانية ولا إيميل ثانٍ
  const cr0 = findRequestSafe_(requestId) || {};
  issueCopy_({ Source: NI_SRC_.REQ, SourceID: id, RequestID: str_(requestId), Author: user.name, Role: user.role, Clinic: cr0.clinic || '', Branch: cr0.branch || '', Type: type, Message: message });
  logAction_(requestId, 'بلاغ (' + type + ')', user.name);
  // البلاغ (من الطبيب أو الممرضة): التموين + الأدمن + الجودة + كل من لديه صلاحية البلاغات — إيميل واحد بلا تكرار
  const creq = findRequestSafe_(requestId);
  const subject = 'بلاغ جديد (' + type + ') على الطلب ' + requestId + ' · New complaint';
  const body = mailMsg_({ order: ['ar', 'en'], id: str_(requestId), req: creq, step: -1, urgent: true,
    ar: { title: 'بلاغ جديد على الطلب: ' + type, lead: 'من ' + user.name + ' (' + user.role + '):', lines: [message], action: 'راجع البلاغ وتابع معالجته.', btn: 'افتح البلاغات' },
    en: { title: 'New complaint on the request: ' + type, lead: 'From ' + user.name + ' (' + user.role + '):', lines: [message], action: 'Review the complaint and follow it up.', btn: 'Open complaints' } });
  nk_('complaint'); notifyMany_(['procurement', 'admin', 'quality'], ['complaints', 'complaints_close'], subject, body);
  return { id: id };
}

function getComplaints_(user, openOnly) {
  const ids = scopedRequestIds_();
  // قسم الطلب (أسنان / جلدية) لتصنيف البلاغات
  const dept = {};
  requestRows_().forEach(function (r) { dept[str_(r.RequestID)] = normDept_(r.Department) || clinicDept_(r.Clinic) || ''; });
  return read_('Complaints').rows.filter(function (r) { return str_(r.ComplaintID) && (!ids || ids[str_(r.RequestID)]); })
    .map(function (r) {
      return { dept: dept[str_(r.RequestID)] || '',
        id: str_(r.ComplaintID), time: r.Timestamp, requestId: str_(r.RequestID), author: str_(r.Author),
        role: str_(r.Role), type: str_(r.Type), message: str_(r.Message),
        resolved: r.Resolved === true || str_(r.Resolved).toUpperCase() === 'TRUE',
        resolvedBy: str_(r.ResolvedBy), resolvedAt: r.ResolvedAt, resolveNote: str_(r.ResolveNote),
        progress: str_(r.Progress), procReply: str_(r.ProcReply), procBy: str_(r.ProcBy), procAt: r.ProcAt, doneAt: r.DoneAt
      };
    })
    .filter(function (c) { return !openOnly || !c.resolved; })
    .sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); });
}

/** إغلاق بلاغ مع ملاحظة (ماذا تم): تُحفظ مع البلاغ، وتُكتب تعليقاً على الطلب، ويُبلَّغ صاحب البلاغ */
function resolveComplaint_(user, complaintId, note) {
  note = clean_(note, 1000);
  if (!note) throw new Error('ERR_NOTE_REQUIRED');
  let c;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('Complaints');
    const row = t.rows.filter(function (r) { return str_(r.ComplaintID) === str_(complaintId); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const closed = row.Resolved === true || str_(row.Resolved).toUpperCase() === 'TRUE';
    // بلاغ أُغلق سابقاً بدون ملاحظة: تُضاف ملاحظته لاحقاً (يبقى من أغلقه ووقته كما هو)
    if (closed && str_(row.ResolveNote)) throw new Error('ERR_ALREADY_RESOLVED');
    // الجودة تغلق فقط بعد أن يرد التموين ويضغط «جاري المعالجة» ثم «تمت المعالجة»
    if (!closed && str_(row.Progress) !== CMP_DONE_) throw new Error('ERR_NOT_HANDLED');
    const now = new Date();
    setCells_(t, row, closed ? { ResolveNote: note } : { Resolved: true, ResolvedBy: user.name, ResolvedAt: now, ResolveNote: note });
    c = { id: str_(row.ComplaintID), req: str_(row.RequestID), author: str_(row.Author), type: str_(row.Type), late: closed };
    append_('Comments', { Timestamp: now, RequestID: c.req, Author: user.name, Role: user.role,
      Message: (closed ? '📝 ملاحظة إغلاق البلاغ (' : '✅ أُغلق البلاغ (') + c.type + '): ' + note });
    logAction_(c.req, (closed ? 'ملاحظة إغلاق بلاغ ' : 'إغلاق بلاغ ') + c.id + ' — ' + note, user.name);
    issueSync_(c.id, NI_ST_.CLOSED, note, user.name);
  });
  if (c.author && c.author !== user.name) {
    const req = findRequestSafe_(c.req);
    nk_('complaint'); notifyUser_(c.author, 'أُغلق بلاغك على الطلب ' + c.req + ' · Your complaint was closed', mailMsg_({ order: ['ar', 'en'], id: c.req, req: req,
      ar: { title: 'أُغلق بلاغك (' + c.type + ')', lead: (c.late ? 'ملاحظة الإغلاق من ' : 'أغلقه ') + user.name + (c.late ? ':' : ' بالملاحظة:'), lines: [note] },
      en: { title: 'Your complaint was closed (' + c.type + ')', lead: (c.late ? 'Closing note from ' : 'Closed by ') + user.name + (c.late ? ':' : ' with the note:'), lines: [note] } }));
  }
  return true;
}

/*
 * معالجة البلاغ من التموين: يدخل على البلاغ ويرد — «جاري المعالجة» أولاً ثم «تمت المعالجة» (الرد إلزامي في كل خطوة).
 * يُكتب الرد على الطلب (يراه الطبيب والممرضة)، ويُبلَّغ صاحب البلاغ والجودة/التنفيذية/الأدمن. بعد «تمت المعالجة» تغلقه الجودة.
 */
const CMP_PROG_ = 'جاري المعالجة', CMP_DONE_ = 'تمت المعالجة';
function complaintProgress_(user, complaintId, step, reply) {
  reply = clean_(reply, 1000);
  if (!reply) throw new Error('ERR_REPLY_REQUIRED');
  const to = step === 'done' ? CMP_DONE_ : step === 'progress' ? CMP_PROG_ : '';
  if (!to) throw new Error('ERR_BAD_TRANSITION');
  let c;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('Complaints');
    const row = t.rows.filter(function (r) { return str_(r.ComplaintID) === str_(complaintId); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (row.Resolved === true || str_(row.Resolved).toUpperCase() === 'TRUE') throw new Error('ERR_ALREADY_RESOLVED');
    const cur = str_(row.Progress);
    if (to === CMP_PROG_ && cur) throw new Error('ERR_BAD_TRANSITION');
    if (to === CMP_DONE_ && cur !== CMP_PROG_) throw new Error('ERR_NOT_IN_PROGRESS');
    const now = new Date(), obj = { Progress: to, ProcReply: reply, ProcBy: user.name, ProcAt: now };
    if (to === CMP_DONE_) obj.DoneAt = now;
    setCells_(t, row, obj);
    c = { id: str_(row.ComplaintID), req: str_(row.RequestID), author: str_(row.Author), type: str_(row.Type) };
    append_('Comments', { Timestamp: now, RequestID: c.req, Author: user.name, Role: user.role,
      Message: (to === CMP_DONE_ ? '✅ ' : '🛠️ ') + 'التموين — ' + to + ' (بلاغ ' + c.type + '): ' + reply });
    logAction_(c.req, 'بلاغ ' + c.id + ': ' + to + ' — ' + reply, user.name);
    issueSync_(c.id, to, reply, user.name);
  });
  const req = findRequestSafe_(c.req);
  const subject = (to === CMP_DONE_ ? '✅ تمت معالجة البلاغ' : '🛠️ جاري معالجة البلاغ') + ' على الطلب ' + c.req + ' · ' + (to === CMP_DONE_ ? 'Complaint handled' : 'Complaint in progress');
  const body = mailMsg_({ order: ['ar', 'en'], id: c.req, req: req,
    ar: { title: to + ' (' + c.type + ')', lead: 'رد التموين (' + user.name + '):', lines: [reply], action: to === CMP_DONE_ ? 'الجودة: راجع المعالجة وأغلق البلاغ بملاحظة.' : '', btn: 'افتح البلاغات' },
    en: { title: (to === CMP_DONE_ ? 'Handled' : 'In progress') + ' (' + c.type + ')', lead: 'Procurement reply (' + user.name + '):', lines: [reply], action: to === CMP_DONE_ ? 'Quality: review and close the complaint with a note.' : '', btn: 'Open complaints' } });
  nk_('complaint'); if (c.author && c.author !== user.name) notifyUser_(c.author, subject, body);
  notifyPerm_('complaints_close', subject, body);
  return { id: c.id, progress: to };
}

function addNotice_(user, toRole, message) {
  if (arguments.length > 3) { toRole = arguments[arguments.length - 2]; message = arguments[arguments.length - 1]; }
  message = clean_(message, 1000);
  toRole = str_(toRole);
  if (['تموين', 'ممرضة', 'طبيب', 'الكل'].indexOf(toRole) === -1) throw new Error('ERR_BAD_TARGET');
  if (!message) throw new Error('ERR_REQUIRED');
  append_('Notices', { Timestamp: new Date(), FromRole: user.role, FromName: user.name, ToRole: toRole, Message: message });
  return true;
}

function getNotices_(user) {
  const target = NOTICE_TARGET_BY_SCREEN[user.screen];
  return read_('Notices').rows
    .filter(function (r) { return str_(r.Message) && (str_(r.ToRole) === 'الكل' || (target && str_(r.ToRole) === target) || MGMT_SCREENS.indexOf(user.screen) !== -1); })
    .map(function (r) { return { time: r.Timestamp, fromRole: str_(r.FromRole), fromName: str_(r.FromName), toRole: str_(r.ToRole), message: str_(r.Message) }; })
    .sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); })
    .slice(0, 10);
}

/** تنبيهات تظهر أعلى الشاشة حسب الدور */
function getAlerts_(user) {
  const now = Date.now();
  const alerts = [];
  if (user.screen === 'procurement' || user.screen === 'admin') { const pendingReturns = getRequestReturns_(user).filter(function (r) { return r.status === 'pending'; }).length; if (pendingReturns) alerts.push({ type: 'info', code: 'alert_returns_pending', n: pendingReturns }); }
  // مشاكل الاستلام المؤثرة على الحسبة: التموين (قرار) + أصحاب receipt_audit (متابعة) + المالية (اعتماد فوق الحد)
  if (user.screen === 'procurement' || user.screen === 'admin' || (user.perms || []).indexOf('receipt_audit') !== -1 || (user.perms || []).indexOf('finance') !== -1) {
    const iss = getReceiptIssues_(user).issues;
    const open = iss.filter(function (x) { return x.status === RI_ST.OPEN || ((user.perms || []).indexOf('receipt_audit') !== -1 && user.screen !== 'procurement' && x.status === RI_ST.FINANCE); }).length;
    const fin = (user.perms || []).indexOf('finance') !== -1 ? iss.filter(function (x) { return x.status === RI_ST.FINANCE; }).length : 0;
    if (open) alerts.push({ type: 'danger', code: 'alert_receipt_issue', n: open });
    if (fin) alerts.push({ type: 'danger', code: 'alert_receipt_issue_fin', n: fin });
  }
  // الحوكمة: كل ما يحتاج متابعة (الجودة والأدمن)
  if ((user.perms || []).indexOf('governance') !== -1) {
    const gc = getGovernance_(user, { days: 2 }).counts;
    if (gc.late) alerts.push({ type: 'danger', code: 'alert_gov_late', n: gc.late });
    const fl = gc.notes + gc.issues + gc.returns + gc.rejects + gc.procRejects;
    if (fl) alerts.push({ type: 'warning', code: 'alert_gov_flags', n: fl });
    if (gc.unsent) alerts.push({ type: 'warning', code: 'alert_gov_unsent', n: gc.unsent });
  }
  // مراحل متأخرة عن «قواعد الطلبات» يملكها هذا الدور الآن
  if (['nurse', 'doctor', 'procurement', 'branch', 'admin'].indexOf(user.screen) !== -1) { const late = myLateStages_(user); if (late) alerts.push({ type: 'danger', code: 'alert_stage_late', n: late }); }
  const reqs = requestRows_().map(mapRequest_);
  function hoursSince(v) { return (now - toMs_(v)) / 36e5; }
  if (user.screen === 'nurse') {
    const mine = queryRequests_({ nurse: user.name });
    const toReceive = mine.filter(function (r) { return r.pendingShipments > 0; }).length;
    const rejected = mine.filter(function (r) { return r.status === ST.REJECTED; }).length;
    if (toReceive) alerts.push({ type: 'info', code: 'alert_to_receive', n: toReceive });
    const arrived = mine.filter(function (r) { return r.atBranch; }).length;
    if (arrived) alerts.push({ type: 'success', code: 'alert_box_arrived', n: arrived });
    if (rejected) alerts.push({ type: 'danger', code: 'alert_rejected', n: rejected });
    const labIn = queryLabCases_(user, { nurse: user.name }).filter(function (c) { return c.toReceive; }).length;
    if (labIn) alerts.push({ type: 'info', code: 'alert_lab_to_receive', n: labIn });
  } else if (user.screen === 'procurement') {
    const myDept = userDept_(user);
    const tkNew = read_('AssetTickets').rows.filter(function (r) { return str_(r.TicketID) && (str_(r.Status) || TK_ST.NEW) === TK_ST.NEW; }).length;
    if (tkNew) alerts.push({ type: 'warning', code: 'alert_asset_new', n: tkNew });
    // الطلبيات الخارجية التي حان موعد وصولها أو تأخرت — حتى لا تُنسى
    const today = riyadh_(Date.now());
    const eoDue = read_('ExtOrders').rows.filter(function (r) { return str_(r.Status) === EO_ST.SENT && ymdStr_(r.ExpectedAt) && ymdStr_(r.ExpectedAt) <= today; }).length;
    if (eoDue) alerts.push({ type: 'danger', code: 'alert_ext_due', n: eoDue });
    const all = queryRequests_({}).filter(function (r) { return deptMatch_(myDept, r.department); });
    const ready = all.filter(function (r) { return r.cleared && (r.status === ST.APPROVED || r.status === ST.NEW); });
    const urgent = ready.filter(function (r) { return r.type === 'طارئ'; }).length;
    const toSend = all.filter(function (r) { return r.cleared && (r.status === ST.PREP || r.status === ST.VENDOR_RECV); }).length;
    const urgentReview = all.filter(function (r) { return r.awaitingDoctor && r.type === 'طارئ'; }).length;
    const stale = all.filter(function (r) {
      return [ST.NEW, ST.APPROVED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV].indexOf(r.status) !== -1 && hoursSince(r.submittedAt) > 72;
    }).length;
    if (urgent) alerts.push({ type: 'danger', code: 'alert_urgent_new', n: urgent });
    if (ready.length - urgent) alerts.push({ type: 'info', code: 'alert_new', n: ready.length - urgent });
    if (toSend) alerts.push({ type: 'success', code: 'alert_approved_ready', n: toSend });
    // طلبات أُرسل جزء منها وما زالت لها كميات/أصناف متبقية
    const partial = all.filter(function (r) { return r.sentQty > 0 && r.remainingQty > 0; }).length;
    if (partial) alerts.push({ type: 'warning', code: 'alert_partial', n: partial });
    if (urgentReview) alerts.push({ type: 'warning', code: 'alert_urgent_review', n: urgentReview });
    if (stale) alerts.push({ type: 'warning', code: 'alert_stale', n: stale });
    const overdue = all.filter(function (r) { return r.overdue && stageOf_(r).owner === 'procurement'; }).length;
    const freeN = getFreeItems_(user).length;
    if (freeN) alerts.push({ type: 'info', code: 'alert_free_items', n: freeN });
    if (overdue) alerts.push({ type: 'danger', code: 'alert_overdue_proc', n: overdue });
  } else if (user.screen === 'lab') {
    const lc = queryLabCases_(user, {});
    const fresh = lc.filter(function (c) { return c.items.some(function (i) { return i.status === LAB_ST.NEW; }); });
    const redo = fresh.filter(function (c) { return c.redoOf; }).length;
    const late = lc.filter(function (c) { return c.overdue || c.externalLate; }).length;
    if (redo) alerts.push({ type: 'danger', code: 'alert_lab_redo', n: redo });
    if (fresh.length - redo) alerts.push({ type: 'info', code: 'alert_lab_new', n: fresh.length - redo });
    if (late) alerts.push({ type: 'warning', code: 'alert_lab_late', n: late });
  } else if (user.screen === 'doctor') {
    const pending = queryRequests_({ doctorUser: user }).filter(function (r) { return r.awaitingDoctor; }).length;
    if (pending) alerts.push({ type: 'warning', code: 'alert_pending_review', n: pending });
    const subs = queryRequests_({ doctorUser: user }).reduce(function (a, r) { return a + (r.pendingSubs || 0); }, 0);
    if (subs) alerts.push({ type: 'warning', code: 'alert_pending_subs', n: subs });
    const sv = surveyCycle_();
    if (sv.open && !surveyDone_(sv.id, user.name)) alerts.push({ type: 'info', code: 'alert_survey', n: Math.max(0, Math.ceil((toMs_(sv.closes) - now) / 864e5)) });
  } else {
    const perms = user.perms || [];
    const open = perms.indexOf('complaints') !== -1 ? getComplaints_(user, true).length : 0;
    if (open) alerts.push({ type: 'danger', code: 'alert_open_complaints', n: open });
    if (perms.indexOf('monitor') !== -1) {
      // متأخر = تجاوز موعد الاستلام (الشهري: يوم 1 من الشهر التالي، الطارئ: 48 ساعة)
      const q = queryRequests_({});
      const late = q.filter(function (r) { return r.overdue; }).length;
      const risk = q.filter(function (r) { return r.atRisk; }).length;
      if (late) alerts.push({ type: 'danger', code: 'alert_overdue', n: late });
      if (risk) alerts.push({ type: 'warning', code: 'alert_at_risk', n: risk });
    } else if (perms.indexOf('overview') !== -1) {
      const stale = reqs.filter(function (r) {
        return r.status !== ST.RECEIVED && !isOff_(r.status) && hoursSince(r.submittedAt) > 72;
      }).length;
      if (stale) alerts.push({ type: 'warning', code: 'alert_stale', n: stale });
    }
  }
  return alerts;
}

/* =====================================================================
 *  الإشعارات البريدية (لا تُفشل العملية الأصلية إذا تعذّر الإرسال)
 * ===================================================================== */

const BRAND_ = 'MasarX · مسار اكس'; // اسم المُرسل في الإيميلات
function sendMail_(to, subject, body) {
  if (!to) return;
  // body نص عادي، أو { text, html } من mailMsg_ (إيميل منسّق بلغتين، والنص احتياطي لبرامج البريد البسيطة)
  const html = body && typeof body === 'object' ? body.html : '';
  const text = body && typeof body === 'object' ? body.text : body;
  try { MailApp.sendEmail(to, subject, text, html ? { name: BRAND_, htmlBody: html } : { name: BRAND_ }); } catch (e) { console.error('Mail failed', e); }
}

/* =====================================================================
 *  الإيميلات المنسّقة: هيكل واحد لكل الإيميلات، بلغتين، مناسب للجوال
 *  - الممرضة: الإنجليزي أولاً ثم العربي · الطبيب والتموين والإدارة: العربي أولاً ثم الإنجليزي
 *  - العنوان: رقم الطلب + ما حدث بالعربي + بالإنجليزي
 *  - «المطلوب منك» يظهر فقط عند الحاجة لإجراء، مع زر يفتح الطلب (Settings ← AppUrl)
 * ===================================================================== */
const MAIL_STEPS_ = {
  ar: ['رُفع', 'الاعتماد', 'قيد التجهيز', 'شُحن', 'وصل الفرع', 'استُلم'],
  en: ['Submitted', 'Approval', 'Preparing', 'Shipped', 'At branch', 'Received']
};
const MAIL_TYPE_EN_ = { 'طارئ': 'Emergency', 'شهري': 'Monthly' };
function h_(v) { return String(v === null || v === undefined ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
/** رابط يفتح الطلب في النظام (يُضبط مرة في Settings ← AppUrl = رابط الموقع الذي يدخل منه الفريق) */
function appLink_(id) {
  const u = str_(getSetting_('AppUrl', ''));
  if (!/^https?:\/\//.test(u)) return '';
  return id ? u + (u.indexOf('?') === -1 ? '?' : '&') + 'req=' + encodeURIComponent(id) : u;
}
/** بطاقة الطلب بلغة واحدة: [[العنوان, القيمة], ...] */
function mailCard_(req, lang) {
  if (!req) return [];
  const ar = lang === 'ar';
  return [
    [ar ? 'العيادة' : 'Clinic', req.clinic],
    [ar ? 'الفرع' : 'Branch', req.branch],
    [ar ? 'الطبيب' : 'Doctor', req.doctor || (ar ? 'مستهلكات عيادة' : 'Clinic supplies')],
    [ar ? 'الممرضة' : 'Nurse', req.nurse],
    [ar ? 'نوع الطلب' : 'Type', ar ? req.type : (MAIL_TYPE_EN_[req.type] || req.type)]
  ].filter(function (x) { return str_(x[1]); });
}
/**
 * m = { order: ['ar','en'] أو ['en','ar'], id, req, step (0..5 أو -1), urgent,
 *       ar: { title, lead, action, btn, lines: [], foot }, en: {...},
 *       items: { ar: [عناوين], en: [headers], rows: [[...]] } }
 * يرجع { text, html } لـ sendMail_
 */
function mailMsg_(m) {
  const order = m.order || ['ar', 'en'];
  const link = appLink_(m.id);
  const text = [], blocks = [];
  order.forEach(function (lang) {
    const c = m[lang] || {}, ar = lang === 'ar', dir = ar ? 'rtl' : 'ltr', align = ar ? 'right' : 'left';
    const card = mailCard_(m.req, lang);
    // النص الاحتياطي
    text.push(c.title + (c.lead ? '\n' + c.lead : '') + (c.action ? '\n\n' + (ar ? 'المطلوب منك: ' : 'Your action: ') + c.action : '') +
      ((c.lines || []).length ? '\n' + c.lines.join('\n') : '') +
      (card.length ? '\n\n' + card.map(function (x) { return x[0] + ': ' + x[1]; }).join('\n') : '') +
      (m.id ? '\n' + (ar ? 'رقم الطلب: ' : 'Request: ') + m.id : '') +
      (m.items && m.items.rows.length ? '\n\n' + m.items.rows.map(function (r) { return '- ' + r.join(' · '); }).join('\n') : '') +
      (link && c.btn ? '\n\n' + c.btn + ': ' + link : '') + (c.foot ? '\n\n' + c.foot : ''));
    // HTML: جداول وأنماط داخلية فقط (أغلب برامج البريد تتجاهل <style>)، عرض كامل على الجوال وحد 600px على الكمبيوتر
    const steps = m.step >= 0 ? '<div style="margin:12px 0 4px;line-height:2.1">' + MAIL_STEPS_[lang].map(function (st, i) {
      const done = i < m.step, now = i === m.step;
      return '<span style="display:inline-block;margin:0 0 4px 4px;padding:2px 10px;border-radius:99px;font-size:12px;' +
        (now ? 'background:#2f7fb8;color:#ffffff;font-weight:bold' : done ? 'background:#e2f3ea;color:#237a4b' : 'background:#f1f4f6;color:#7a8a96') + '">' + h_(st) + '</span>';
    }).join('') + '</div>' : '';
    const ask = c.action ? '<div style="margin:14px 0;padding:12px 14px;border:1.5px solid ' + (m.urgent ? '#b5452f' : '#2f7fb8') + ';border-radius:10px;background:' + (m.urgent ? '#fbe8e3' : '#e3eff8') + '">' +
      '<div style="font-weight:bold;color:' + (m.urgent ? '#b5452f' : '#1f5f8c') + ';font-size:15px;line-height:1.6">' + h_((ar ? 'المطلوب منك: ' : 'Your action: ') + c.action) + '</div>' +
      (link && c.btn ? '<a href="' + h_(link) + '" style="display:block;margin-top:10px;padding:12px 14px;background:#2f7fb8;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:bold;text-align:center;font-size:15px">' + h_(c.btn) + '</a>' : '') + '</div>' : '';
    const lines = (c.lines || []).length ? '<div style="margin:10px 0;font-size:14px;line-height:1.8;color:#14212b">' + c.lines.map(h_).join('<br>') + '</div>' : '';
    const cardH = card.length ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:10px 0;font-size:14px;border-collapse:collapse">' +
      card.map(function (x) { return '<tr><td style="padding:3px 0;color:#5b6b77;width:34%;vertical-align:top">' + h_(x[0]) + '</td><td style="padding:3px 0;font-weight:bold;color:#14212b">' + h_(x[1]) + '</td></tr>'; }).join('') + '</table>' : '';
    const itemsH = m.items && m.items.rows.length ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0;font-size:13px;border-collapse:collapse;border:1px solid #dbe3e9">' +
      '<tr>' + m.items[lang].map(function (x, i) { return '<th style="padding:7px 8px;background:#f1f4f6;color:#5b6b77;text-align:' + (i ? 'center' : align) + ';font-weight:bold">' + h_(x) + '</th>'; }).join('') + '</tr>' +
      m.items.rows.map(function (r) { return '<tr>' + r.map(function (v, i) { return '<td style="padding:7px 8px;border-top:1px solid #dbe3e9;color:#14212b;text-align:' + (i ? 'center' : align) + (i ? '' : ';word-break:break-word') + '">' + h_(v) + '</td>'; }).join('') + '</tr>'; }).join('') + '</table>' : '';
    blocks.push('<div dir="' + dir + '" lang="' + lang + '" style="text-align:' + align + ';padding:18px 18px 16px;font-family:' + (ar ? 'Tahoma,Arial,sans-serif' : 'Arial,Helvetica,sans-serif') + '">' +
      '<div style="font-size:19px;font-weight:bold;color:#14212b;line-height:1.5">' + h_(c.title) + '</div>' +
      (c.lead ? '<div style="margin-top:6px;font-size:15px;line-height:1.75;color:#33434f">' + h_(c.lead) + '</div>' : '') +
      ask + steps + lines + cardH + itemsH +
      (c.foot ? '<div style="margin-top:12px;font-size:12px;color:#7a8a96;line-height:1.6">' + h_(c.foot) + '</div>' : '') + '</div>');
  });
  const html = '<div style="margin:0;padding:12px 8px;background:#eef3f6">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dbe3e9;border-radius:12px;border-collapse:separate;overflow:hidden">' +
    '<tr><td style="background:#2f7fb8;color:#ffffff;padding:12px 18px;font-family:Arial,Tahoma,sans-serif;font-size:15px;font-weight:bold">' + h_(BRAND_) +
      (m.id ? '<span style="float:right;font-family:monospace;font-weight:normal;font-size:13px;direction:ltr">' + h_(m.id) + '</span>' : '') + '</td></tr>' +
    blocks.map(function (b, i) { return '<tr><td style="' + (i ? 'border-top:1px dashed #cfd9e0' : '') + '">' + b + '</td></tr>'; }).join('') +
    '</table></div>';
  // إشعار الجوال: سطران بلغة المستلم الأولى، والضغط يفتح الطلب
  const f = m[order[0]] || {}, s2 = m[order[1]] || {};
  const push = { title: f.title, tag: m.id || '', url: m.id ? '/?req=' + encodeURIComponent(m.id) : '/',
    body: [m.id ? m.id + (m.req && m.req.clinic ? ' · ' + m.req.clinic : '') : '', f.action || f.lead || '', s2.title || ''].filter(String).join('\n').slice(0, 240) };
  return { text: text.join('\n\n──────────\n\n'), html: html, push: push };
}
/** جدول أصناف قصير للإيميل: cols = [['المطلوب','Requested', fn(it)], ...] */
function mailItems_(list, cols) {
  return {
    ar: ['الصنف'].concat(cols.map(function (c) { return c[0]; })),
    en: ['Item'].concat(cols.map(function (c) { return c[1]; })),
    rows: (list || []).slice(0, 40).map(function (it) { return [it.name || it.item].concat(cols.map(function (c) { return c[2](it); })); })
  };
}
/** إيميل لعدة أدوار/صلاحيات معاً بدون تكرار نفس العنوان (مثل البلاغات) */
function notifyMany_(screens, perms, subject, body) {
  deliver_(read_('Users').rows.filter(function (u) {
    if (!str_(u.Name)) return false;
    const sc = roleScreen_(u.Role);
    const ps = permsOf_({ role: str_(u.Role), screen: sc });
    return screens.indexOf(sc) !== -1 || perms.some(function (p) { return ps.indexOf(p) !== -1; });
  }), subject, body);
}

const QTY_REQ_ = ['المطلوب', 'Requested', function (it) { return it.qty !== undefined ? it.qty : it.requestedQty; }];
/** للطبيب أو مدير الفرع: طلب بانتظار اعتمادك (عند الرفع، أو بعد إعادة الإرسال) — العربي أولاً */
function approvalMail_(req, items, o) {
  o = o || {};
  const bm = o.branch, em = req.type === 'طارئ';
  return mailMsg_({ order: ['ar', 'en'], id: req.id, req: req, step: 1, urgent: em,
    ar: { title: (o.resent ? 'طلب مُعاد لمراجعتك' : em ? 'طلب طارئ بانتظار اعتمادك' : 'طلب جديد بانتظار اعتمادك'),
      lead: o.resent ? 'أعادت الممرضة ' + req.nurse + ' إرسال الطلب بعد التعديل.' + (o.note ? ' ملاحظتها: ' + o.note : '')
        : 'رفعت ' + req.nurse + ' طلباً ' + (bm ? 'لفرعك' : 'لعيادتك') + ' ويحتاج اعتمادك قبل أن يبدأ التموين التجهيز.',
      action: 'راجع الكميات ثم اعتمد الطلب، أو ارفضه مع ذكر السبب.', btn: 'افتح الطلب واعتمد',
      foot: (bm ? 'وصلك هذا الإيميل لأنك مدير الفرع.' : 'وصلك هذا الإيميل لأن الطلب باسمك.') + ' رسالة آلية، لا ترد عليها.' },
    en: { title: (o.resent ? 'A request was sent back for your review' : em ? 'Emergency request awaiting your approval' : 'New request awaiting your approval'),
      lead: o.resent ? 'Nurse ' + req.nurse + ' sent the request again after editing it.' + (o.note ? ' Her note: ' + o.note : '')
        : 'Nurse ' + req.nurse + ' raised a request for your ' + (bm ? 'branch' : 'clinic') + '. Procurement starts preparing once you approve it.',
      action: 'Review the quantities, then approve or reject with a reason.', btn: 'Open and approve',
      foot: (bm ? 'You received this as the branch manager.' : 'You received this because the request is in your name.') + ' Automatic message, please do not reply.' },
    items: mailItems_(items, [QTY_REQ_]) });
}
/** للتموين: طلب جديد (أو طارئ لدى الطبيب) — العربي أولاً */
function procNewMail_(req, items, kind) {
  const em = req.type === 'طارئ', waiting = kind === 'waiting';
  const why = { lab: ['طلب مستهلكات المعمل — لا يحتاج اعتماداً، ويُسلَّم للمعمل مباشرة بلا بوكس.', 'Lab supplies request: no approval needed, handed to the lab without a box.'],
    clinic: ['طلب مستهلكات عيادة — بدون طبيب ولا يحتاج اعتماداً.', 'Clinic supplies request: no doctor, no approval needed.'],
    noacc: ['الطبيب ليس له حساب في النظام — لا يحتاج اعتماداً.', 'The doctor has no account in the system: no approval needed.'],
    waiting: ['طلب طارئ ما زال لدى الطبيب للاعتماد — للاستعداد فقط.', 'An emergency request still awaiting the doctor: for your heads-up only.'] }[kind];
  return mailMsg_({ order: ['ar', 'en'], id: req.id, req: req, step: waiting ? 1 : 2, urgent: em,
    ar: { title: waiting ? 'طلب طارئ بانتظار اعتماد الطبيب' : em ? 'طلب طارئ جديد' : 'طلب مستلزمات جديد', lead: why[0],
      action: waiting ? '' : 'جهّز الطلب وأرسله.', btn: 'افتح في التموين', lines: req.department ? ['القسم: ' + req.department] : [] },
    en: { title: waiting ? 'Emergency request awaiting the doctor' : em ? 'New emergency request' : 'New supplies request', lead: why[1],
      action: waiting ? '' : 'Prepare and dispatch the request.', btn: 'Open in procurement' },
    items: mailItems_(items, [QTY_REQ_]) });
}

function notifyRole_(screen, subject, body) {
  deliver_(read_('Users').rows.filter(function (u) { return roleScreen_(u.Role) === screen; }), subject, body);
}

/** إيميل لكل من لديه صلاحية معيّنة (مثلاً المتابعة أو إغلاق البلاغات) */
function notifyPerm_(perm, subject, body) {
  deliver_(read_('Users').rows.filter(function (u) {
    if (!str_(u.Name)) return false;
    return permsOf_({ role: str_(u.Role), screen: roleScreen_(u.Role) }).indexOf(perm) !== -1;
  }), subject, body);
}

/** إيميل وإشعار لمجموعة أسماء حسابات (بلا تكرار) */
function notifyNames_(names, subject, body) {
  const want = {};
  (names || []).forEach(function (n) { if (str_(n)) want[str_(n)] = true; });
  const users = read_('Users').rows.filter(function (u) { return want[str_(u.Name)]; });
  return users.length ? deliver_(users, subject, body) : false;
}
/** مدير التشغيل (كل الفروع) */
function opsManagers_() {
  return read_('Users').rows.filter(function (u) { return str_(u.Name) && str_(u.Role) === OPS_ROLE_; }).map(function (u) { return str_(u.Name); });
}

function notifyUser_(name, subject, body) {
  const u = read_('Users').rows.filter(function (r) { return str_(r.Name) === str_(name); })[0];
  return u ? deliver_([u], subject, body) : false;
}

/*
 * أنواع الإشعارات (صفحة الأدمن): لكل نوع تشغيل/إيقاف، الإيميل، إشعار الجوال، وأدوار إضافية تستلم نسخة.
 * كل مكان يرسل إشعاراً يحدد نوعه بـ nk_('…') قبل الإرسال؛ deliver_ يطبّق إعداد النوع.
 * Settings ← NotifyConfig = {"digest": {"off": true}, "complaint": {"roles": ["إدارة تنفيذية"], "email": false}}
 */
const NOTIFY_TYPES_ = [
  // [المفتاح, الاسم, من يستلمه افتراضياً, المرحلة]
  ['approval', 'طلب بانتظار الاعتماد', 'الطبيب أو مدير الفرع', 'الاعتماد'],
  ['proc_new', 'طلب جديد أو معتمد للتجهيز', 'التموين (حسب القسم)', 'التجهيز'],
  ['substitute', 'البديل وقرار الطبيب عليه', 'الطبيب ثم التموين', 'التجهيز'],
  ['rejected', 'رفض الطلب أو صنف منه', 'الممرضة', 'الاعتماد / التجهيز'],
  ['cancelled', 'إلغاء الطلب', 'الممرضة', 'التجهيز'],
  ['item_removed', 'حذف الممرضة صنفاً من الطلب', 'التموين', 'التجهيز'],
  ['shipped', 'إرسال الطلب أو شحنة جزئية', 'الممرضة', 'الإرسال'],
  ['driver', 'مهام نقل البوكسات', 'السائق', 'الوصول للفرع'],
  ['box_picked', 'استلام السواق للشحنة (جاري النقل للفرع)', 'الممرضة', 'الوصول للفرع'],
  ['box_arrived', 'وصول البوكس للفرع', 'الممرضة', 'الوصول للفرع'],
  ['arrived_watch', 'وصول الطلب للفرع — للمتابعة', 'الطبيب ومدير التشغيل ومدير الفرع', 'الوصول للفرع'],
  ['received', 'استلام الممرضة للطلب', 'الطبيب', 'الاستلام'],
  ['received_watch', 'تم الاستلام — للمتابعة', 'التموين ومدير الفرع', 'الاستلام'],
  ['receipt_reject', 'رفض صنف عند الاستلام', 'التموين', 'الاستلام'],
  ['receipt_issue', 'مشكلة استلام تؤثر على الحسبة (نقص / صنف خطأ / تالف)', 'صلاحية مراجعة مشاكل الاستلام + التموين', 'الاستلام'],
  ['reverted', 'التراجع عن خطوة', 'الممرضة', 'كل المراحل'],
  ['nudge', 'تنبيه طلب متأخر (من المتابعة)', 'صاحب المرحلة', 'كل المراحل'],
  ['stage_late', 'تأخر مرحلة عن وقتها في «قواعد الطلبات» (تلقائي)', 'صاحب المرحلة: الطبيب / مدير الفرع / التموين / الممرضة', 'كل المراحل'],
  ['governance', 'ملخص الحوكمة والمراقبة اليومي', 'صلاحية الحوكمة (الجودة والأدمن)', 'المتابعة'],
  ['digest', 'ملخص المواعيد اليومي', 'التموين + صلاحية المتابعة', 'المتابعة'],
  ['reminder', 'تذكير مهلة الطلب الشهري', 'الأطباء والممرضات', 'قبل الرفع'],
  ['complaint', 'البلاغات (شحنة / عهدة / مستهلك)', 'التموين والجودة والإدارة', 'بعد الاستلام'],
  ['asset', 'بلاغات أدوات العهدة', 'التموين ثم الممرضة', 'العهدة'],
  ['survey', 'استبيان التمريض', 'صلاحية الاستبيانات', 'الجودة'],
  ['doc_survey', 'استبيان رضا الأطباء', 'الأطباء', 'الجودة'],
  ['lab', 'حالات المعمل', 'المعمل والممرضة والطبيب', 'المعمل'],
  ['external', 'الطلبيات الخارجية', 'التموين', 'الشراء'],
  ['maint_new', 'بلاغ صيانة أو طلب فرع جديد', 'الصيانة (والإدارة للاعتماد)', 'الفرع'],
  ['maint_update', 'تحديث بلاغ الفرع', 'مدير الفرع', 'الفرع']
];
const NOTIFY_KEY_ = 'NotifyConfig';
let NK_ = '';
function nk_(kind) { NK_ = kind; }
function notifyConfig_() {
  if (MEMO_.notifyCfg) return MEMO_.notifyCfg;
  let o = {};
  try { o = JSON.parse(str_(getSetting_(NOTIFY_KEY_, '')) || '{}') || {}; } catch (e) { o = {}; }
  return (MEMO_.notifyCfg = o && typeof o === 'object' && !Array.isArray(o) ? o : {});
}
function notifyOn_(kind) { return !(notifyConfig_()[kind] || {}).off; }
function getNotifyConfig_() {
  const cfg = notifyConfig_();
  return {
    types: NOTIFY_TYPES_.map(function (d) {
      const c = cfg[d[0]] || {};
      return { key: d[0], label: d[1], to: d[2], stage: d[3], on: !c.off, email: c.email !== false, push: c.push !== false, roles: Array.isArray(c.roles) ? c.roles : [] };
    }),
    roles: read_('Roles').rows.map(function (r) { return str_(r.RoleName); }).filter(String)
  };
}
function saveNotifyConfig_(user, list) {
  if (!Array.isArray(list)) throw new Error('ERR_REQUIRED');
  const roles = getNotifyConfig_().roles, keys = NOTIFY_TYPES_.map(function (d) { return d[0]; }), out = {};
  list.forEach(function (x) {
    if (!x || keys.indexOf(str_(x.key)) === -1) return;
    const o = {};
    if (x.on === false) o.off = true;
    if (x.email === false) o.email = false;
    if (x.push === false) o.push = false;
    const rs = (Array.isArray(x.roles) ? x.roles : []).map(str_).filter(function (r) { return roles.indexOf(r) !== -1; });
    if (rs.length) o.roles = rs.filter(function (r, i) { return rs.indexOf(r) === i; });
    if (Object.keys(o).length) out[str_(x.key)] = o;
  });
  const js = JSON.stringify(out);
  withLock_(function () {
    const t = freshTable_('Settings'), row = t.rows.filter(function (r) { return str_(r.Key) === NOTIFY_KEY_; })[0];
    if (!row) append_('Settings', { Key: NOTIFY_KEY_, Value: js, Notes: 'أنواع الإشعارات من صفحة الأدمن: off = موقوف، email/push = false لإيقاف القناة، roles = أدوار تستلم نسخة' });
    else if (str_(row.Value) !== js) setCells_(t, row, { Value: js });
    logAction_('', 'تعديل إعدادات الإشعارات: ' + js, user.name);
  });
  resetMemo_();
  return getNotifyConfig_();
}

/** يوصل الإشعار لمستخدمين: إيميل لمن له إيميل (بدون تكرار) + إشعار جوال لكل أجهزتهم. يرجع true إن أُرسل إيميل
 *  — حسب إعداد نوع الإشعار الحالي (nk_): موقوف = لا شيء، وقناة موقوفة لا تُرسل، والأدوار الإضافية تستلم نسخة */
function deliver_(users, subject, body) {
  const cfg = NK_ ? notifyConfig_()[NK_] || {} : {};
  if (cfg.off) return false;
  if (Array.isArray(cfg.roles) && cfg.roles.length) {
    users = users.concat(read_('Users').rows.filter(function (u) { return str_(u.Name) && cfg.roles.indexOf(str_(u.Role)) !== -1; }));
  }
  const emails = {}, names = [];
  users.forEach(function (u) {
    const em = str_(u.Email), nm = str_(u.Name);
    if (em && !emails[em.toLowerCase()]) emails[em.toLowerCase()] = em;
    if (nm && names.indexOf(nm) === -1) names.push(nm);
  });
  const to = cfg.email === false ? [] : Object.keys(emails).map(function (k) { return emails[k]; });
  if (to.length) sendMail_(to.join(','), subject, body);
  if (cfg.push !== false) pushNotify_(names, subject, body);
  return to.length > 0;
}

/* =====================================================================
 *  تذكير مهلة الطلب الشهري (حسب «قواعد الطلبات»): يوم بداية النافذة للجميع، وقبل نهايتها وآخر يوم
 *  لمن لم يُرفع طلب طبيبه الشهري بعد (الطبيب وممرضاته) + من عنده طلبات بانتظار اعتماده.
 *  كل تذكير يُرسل مرة واحدة في الشهر (سجل في Settings ← MonthlyRemindersSent).
 *  Render: يستدعيه الخادم دورياً (cronTick_) · Apps Script: فقط بعد تشغيل installReminders يدوياً
 *  (حتى لا يرسل الرابط البديل تذكيراً مكرراً من بيانات قديمة).
 * ===================================================================== */
const REMIND_LOG_KEY_ = 'MonthlyRemindersSent';
function remindKinds_(R, day) {
  const k = [];
  if (day === R.winStart) k.push('open');
  const soon = R.winEnd - R.remindDaysBefore;
  if (R.remindDaysBefore > 0 && soon > R.winStart && day === soon) k.push('soon');
  if (day === R.winEnd && R.winEnd !== R.winStart) k.push('last');
  return k;
}
function monthlyReminders_(nowMs) {
  const now = nowMs || Date.now();
  resetMemo_();
  const R = orderRules_();
  if (!R.remindOn) return [];
  const ymd = riyadh_(now), day = Number(ymd.slice(8, 10)), month = ymd.slice(0, 7);
  if (new Date(now + 3 * 36e5).getUTCHours() < R.remindHour) return [];
  let kinds = remindKinds_(R, day);
  if (!kinds.length) return [];
  // يُسجَّل قبل الإرسال: لو تكرر الاستدعاء (أكثر من خادم/مشغّل) لا يتكرر التذكير
  withLock_(function () {
    resetMemo_();
    const t = freshTable_('Settings');
    const row = t.rows.filter(function (r) { return str_(r.Key) === REMIND_LOG_KEY_; })[0];
    let log = {};
    try { log = JSON.parse(str_(row && row.Value) || '{}') || {}; } catch (e) { log = {}; }
    const sent = log.month === month ? (log.sent || []) : [];
    kinds = kinds.filter(function (k) { return sent.indexOf(k) === -1; });
    if (!kinds.length) return;
    const js = JSON.stringify({ month: month, sent: sent.concat(kinds) });
    if (row) setCells_(t, row, { Value: js });
    else append_('Settings', { Key: REMIND_LOG_KEY_, Value: js, Notes: 'تذكيرات مهلة الطلب الشهري المرسلة هذا الشهر (لا تُعدَّل يدوياً)' });
  });
  if (!kinds.length) return [];
  resetMemo_();
  const usage = orderUsage_(), acc = doctorAccounts_();
  const docs = read_('Doctors').rows.map(function (r) { return { name: str_(r.DoctorName), nurses: nurseList_(r.NurseName) }; })
    .filter(function (d) { return d.name; });
  // طلب شهري لكل فرع يعمل به الطبيب: الناقص = فرع بلا طلب شهري هذا الشهر
  const missingBranches = function (name) {
    const brs = doctorBranches_(name).list;
    if (!brs.length) return ((usage[name] || {}).monthly || 0) > 0 ? [] : [''];
    return brs.filter(function (b) { return !(((usage[name + '|' + b] || {}).monthly || 0) > 0); });
  };
  const pending = {};
  queryRequests_({}).forEach(function (r) {
    if (r.awaitingDoctor && r.approver !== 'branch' && acc[r.doctor]) pending[acc[r.doctor]] = (pending[acc[r.doctor]] || 0) + 1;
  });
  const dueAr = 'يوم ' + R.winEnd, dueEn = 'day ' + R.winEnd, out = [];
  kinds.forEach(function (kind) {
    // لكل شخص: الأطباء الذين يخصونه (الطبيب نفسه، أو الممرضة لأطبائها)
    const who = {};
    const add = function (person, doc) { if (person) (who[person] = who[person] || []).indexOf(doc) === -1 && who[person].push(doc); };
    docs.forEach(function (d) {
      const miss = kind === 'open' ? [''] : missingBranches(d.name);
      if (!miss.length) return; // رُفع طلبه الشهري في كل فروعه — لا تذكير
      miss.forEach(function (b) {
        const label = d.name + (b && doctorBranches_(d.name).list.length > 1 ? ' (' + b + ')' : '');
        add(acc[d.name], label);
        d.nurses.forEach(function (n) { add(n, label); });
      });
    });
    if (kind !== 'open') Object.keys(pending).forEach(function (p) { if (!who[p]) who[p] = []; });
    Object.keys(who).forEach(function (person) {
      const list = who[person], pend = kind === 'open' ? 0 : pending[person] || 0;
      if (!list.length && !pend) return;
      const ar = kind === 'open' ? { t: 'فتحت نافذة الطلب الشهري', l: 'ارفع الطلب الشهري من ' + R.winStart + ' إلى ' + R.winEnd + ' — آخر مهلة ' + dueAr + '.' }
        : kind === 'soon' ? { t: 'باقي ' + R.remindDaysBefore + ' يوم على مهلة الطلب الشهري', l: 'آخر مهلة ' + dueAr + ' ولم يُرفع الطلب الشهري بعد.' }
        : { t: 'اليوم آخر مهلة للطلب الشهري', l: 'اليوم ' + dueAr + ' آخر يوم لرفع الطلب الشهري ولم يُرفع بعد.' };
      const en = kind === 'open' ? { t: 'The monthly order window is open', l: 'Submit the monthly order from ' + R.winStart + ' to ' + R.winEnd + ' — deadline ' + dueEn + '.' }
        : kind === 'soon' ? { t: R.remindDaysBefore + ' day(s) left for the monthly order', l: 'Deadline ' + dueEn + ' and the monthly order is not submitted yet.' }
        : { t: 'Today is the monthly order deadline', l: 'Today (' + dueEn + ') is the last day and the monthly order is not submitted yet.' };
      const linesAr = [], linesEn = [];
      if (list.length && kind !== 'open') { linesAr.push('بدون طلب شهري: ' + list.join('، ')); linesEn.push('No monthly order: ' + list.join(', ')); }
      if (pend) { linesAr.push('عندك ' + pend + ' طلب بانتظار اعتمادك قبل الصرف.'); linesEn.push(pend + ' request(s) awaiting your approval before dispatch.'); }
      const onlyPend = !list.length;
      const subject = '⏰ ' + (onlyPend ? 'طلبات بانتظار اعتمادك' : ar.t) + ' · ' + (onlyPend ? 'Requests awaiting your approval' : en.t);
      nk_('reminder'); notifyUser_(person, subject, mailMsg_({ order: ['ar', 'en'],
        ar: { title: onlyPend ? 'طلبات بانتظار اعتمادك' : ar.t, lead: onlyPend ? '' : ar.l, lines: linesAr, btn: 'افتح النظام' },
        en: { title: onlyPend ? 'Requests awaiting your approval' : en.t, lead: onlyPend ? '' : en.l, lines: linesEn, btn: 'Open the system' } }));
      out.push({ to: person, kind: kind, doctors: list, pending: pend });
    });
  });
  if (out.length) withLock_(function () { logAction_('', 'تذكير مهلة الطلب الشهري (' + kinds.join('، ') + '): ' + out.length + ' مستلم', 'النظام'); });
  return out;
}
/** Render: كل ~10 دقائق — التذكيرات + الملخص اليومي للمتأخرات مرة واحدة يومياً بعد الساعة 8 */
const DIGEST_DAY_KEY_ = 'DailyDigestSentOn';
function cronTick_(nowMs) {
  NK_ = '';
  const now = nowMs || Date.now(), res = { reminders: monthlyReminders_(now).length, digest: -1, extOrders: extOrderReminders_(now), stageLate: stageLateAlerts_(now) };
  if (new Date(now + 3 * 36e5).getUTCHours() >= 8) { try { res.governance = govDigest_(now); } catch (e) { console.error('govDigest_', e); } }
  const today = riyadh_(now);
  if (new Date(now + 3 * 36e5).getUTCHours() >= 8) {
    let go = false;
    withLock_(function () {
      resetMemo_();
      const t = freshTable_('Settings');
      const row = t.rows.filter(function (r) { return str_(r.Key) === DIGEST_DAY_KEY_; })[0];
      if (row && str_(row.Value) === today) return;
      if (row) setCells_(t, row, { Value: today });
      else append_('Settings', { Key: DIGEST_DAY_KEY_, Value: today, Notes: 'آخر يوم أُرسل فيه ملخص المتأخرات اليومي (لا يُعدَّل يدوياً)' });
      go = true;
    });
    if (go) { resetMemo_(); res.digest = sendDigest_(); }
  }
  return res;
}
/** Apps Script (الرابط البديل): مشغّل كل ساعة للتذكيرات — يُثبَّت يدوياً فقط إذا صار هو النظام الأساسي */
function reminderTick(e) { if (!e || !e.triggerUid) return 0; const n = monthlyReminders_(Date.now()).length; try { stageLateAlerts_(Date.now()); } catch (x) { console.error('stageLateAlerts_', x); } return n; }
function installReminders() {
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'reminderTick'; });
  if (!has) ScriptApp.newTrigger('reminderTick').timeBased().everyHours(1).create();
  return !has;
}

/* =====================================================================
 *  إشعارات الجوال (Web Push) — تعمل على Render فقط: الخادم يضع PushService (يرسل بمفاتيح VAPID).
 *  في Apps Script لا يوجد PushService، فلا شيء يُرسل والواجهة تخفي زر التفعيل.
 * ===================================================================== */
function pushReady_() { return typeof PushService !== 'undefined' && !!PushService && typeof PushService.send === 'function'; }
function savePushSub_(user, sub) {
  if (!pushReady_()) throw new Error('ERR_PUSH_OFF');
  sub = sub && typeof sub === 'object' ? sub : {};
  const ep = str_(sub.endpoint), keys = sub.keys && typeof sub.keys === 'object' ? sub.keys : {};
  const p256 = str_(keys.p256dh), auth = str_(keys.auth);
  if (!/^https:\/\/\S{10,700}$/.test(ep) || !/^[\w-]{20,200}$/.test(p256) || !/^[\w-]{8,100}$/.test(auth)) throw new Error('ERR_REQUIRED');
  const k = JSON.stringify({ p256dh: p256, auth: auth });
  withLock_(function () {
    resetMemo_();
    invalidate_('PushSubs');
    const t = freshTable_('PushSubs');
    const row = t.rows.filter(function (r) { return str_(r.Endpoint) === ep; })[0];
    if (row) setMany_(t, [{ row: row, obj: { User: user.name, Keys: k, CreatedAt: new Date() } }]);
    else append_('PushSubs', { Endpoint: ep, User: user.name, Keys: k, CreatedAt: new Date(), UA: clean_(sub.ua, 120) });
  });
  return true;
}
/** إيقاف الإشعارات على هذا الجهاز (أو عند تسجيل الخروج حتى لا تصل إشعارات المستخدم السابق) */
function removePushSub_(user, endpoint) {
  const ep = str_(endpoint);
  if (!ep) return true;
  withLock_(function () {
    resetMemo_();
    invalidate_('PushSubs');
    const t = freshTable_('PushSubs');
    t.rows.filter(function (r) { return str_(r.Endpoint) === ep && str_(r.User) === user.name; })
      .sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { deleteRow_(t, r); });
  });
  return true;
}
/** زر «إشعار تجريبي»: يصل لكل أجهزة المستخدم نفسه — يرجع عددها */
function testPush_(user) {
  if (!pushReady_()) throw new Error('ERR_PUSH_OFF');
  const n = read_('PushSubs').rows.filter(function (r) { return str_(r.User) === user.name; }).length;
  if (!n) throw new Error('ERR_NOT_FOUND');
  pushNotify_([user.name], '', { push: { title: BRAND_, tag: 'test', url: '/',
    body: 'الإشعارات تعمل على هذا الجهاز ✓\nNotifications work on this device ✓' } });
  return n;
}
/** يستدعيه الخادم لحذف أجهزة ألغت الاشتراك أو انتهى رابطها (رد 404/410 من خدمة الإشعارات) */
function prunePushSubs_(endpoints) {
  const set = {};
  (endpoints || []).forEach(function (e) { set[str_(e)] = 1; });
  MEMO_ = {};
  withLock_(function () {
    invalidate_('PushSubs');
    const t = freshTable_('PushSubs');
    t.rows.filter(function (r) { return set[str_(r.Endpoint)]; })
      .sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { deleteRow_(t, r); });
  });
  flushDirty_();
  return true;
}
/** إشعار لكل أجهزة هؤلاء المستخدمين: من mailMsg_ (عنوان + سطرين + رابط الطلب)، أو من عنوان الإيميل وأول سطرين */
function pushNotify_(names, subject, body) {
  if (!pushReady_() || !names || !names.length) return;
  try {
    const subs = [];
    read_('PushSubs').rows.forEach(function (r) {
      if (names.indexOf(str_(r.User)) === -1) return;
      try { subs.push({ endpoint: str_(r.Endpoint), keys: JSON.parse(str_(r.Keys)) }); } catch (e) { /* سطر تالف */ }
    });
    if (!subs.length) return;
    const p = body && typeof body === 'object' && body.push ? body.push : {
      title: subject, url: '/',
      body: String(body && typeof body === 'object' ? body.text : body || '').split('\n').map(str_).filter(String).slice(0, 2).join('\n').slice(0, 240)
    };
    PushService.send(JSON.stringify(subs), JSON.stringify(p));
  } catch (e) { console.error('Push failed', e); }
}

function notifyNursePartial_(req, r) {
  nk_('shipped');
  if (directDelivery_(req)) {
    notifyUser_(req.nurse, 'جزء من طلبك جاهز من التموين - ' + req.id, 'جزء من طلب مستهلكات المعمل ' + req.id + ' جاهز (' + r.items.map(function (i) { return i.item + ' ×' + i.qty; }).join('، ') + ') — والباقي لاحقاً.');
    return;
  }
  notifyUser_(req.nurse, 'شحنة جزئية من طلبك - ' + req.id + ' (الشحنة ' + r.batch + ') · Partial shipment', mailMsg_({ order: ['en', 'ar'], id: req.id, req: req, step: 3,
    en: { title: 'Part of your request was shipped (shipment ' + r.batch + ')', lead: 'It is in the box, waiting for the driver. The rest (' + r.remainingQty + ' units) follows later.',
      lines: ['In this shipment:'].concat(r.items.map(function (i) { return i.item + ' ×' + i.qty + (i.remaining ? ' (' + i.remaining + ' left)' : ''); }),
        ['', 'Still to come:'], r.remainingItems.map(function (i) { return i.item + ': ' + i.qty + ' of ' + i.target + ' left'; })),
      foot: 'You will get another email when the box reaches your branch. ' + 'You received this because you raised the request. Automatic message, please do not reply.' },
    ar: { title: 'أُرسل جزء من طلبك (الشحنة ' + r.batch + ')', lead: 'الشحنة في البوكس بانتظار السواق.',
      lines: ['في هذه الشحنة:'].concat(r.items.map(function (i) { return i.item + ' ×' + i.qty + (i.remaining ? ' (باقي ' + i.remaining + ')' : ''); }),
        ['', 'المتبقي من الطلب (' + r.remainingQty + ' قطعة) سيُرسل لاحقاً:'], r.remainingItems.map(function (i) { return i.item + ': باقي ' + i.qty + ' من ' + i.target; })),
      foot: 'سيصلك إيميل عندما يصل البوكس فرعك. ' + 'وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' },
  }));
}

function notifyNurseSent_(req) {
  nk_('shipped');
  if (directDelivery_(req)) {
    notifyUser_(req.nurse, 'جاهز للاستلام من التموين - ' + req.id, 'طلبك رقم ' + req.id + ' جاهز — استلمه من التموين' + (autoReceipt_(req) ? '.' : ' ووقّع الاستلام في النظام.'));
    return;
  }
  notifyUser_(req.nurse, 'تم إرسال طلبك - ' + req.id + ' · Your request was shipped', mailMsg_({ order: ['en', 'ar'], id: req.id, req: req, step: 3,
    en: { title: 'Your request was shipped', lead: 'Everything is in the box, waiting for the driver to take it to your branch.', foot: 'You will get another email when the box arrives, to check and sign. You received this because you raised the request. Automatic message, please do not reply.' },
    ar: { title: 'تم إرسال طلبك', lead: 'كل الأصناف في البوكس بانتظار السواق ليوصلها لفرعك.', foot: 'سيصلك إيميل عند وصول البوكس لتفحصي الأصناف وتوقّعي. وصلك هذا الإيميل لأنك رفعتِ الطلب. رسالة آلية، لا تردي عليها.' } }));
}

/* =====================================================================
 *  تقرير طلبات الطبيب (الأصناف × السعر + الإجمالي) لشهر أو فترة تراكمية
 * ===================================================================== */

/** 'YYYY-MM-DD' بتوقيت الرياض → Date (بداية اليوم أو نهايته) */
function parseDay_(v, endOfDay) {
  v = str_(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(v + (endOfDay ? 'T23:59:59.999+03:00' : 'T00:00:00+03:00'));
  return isNaN(d.getTime()) ? null : d;
}

/**
 * opts = { from: 'YYYY-MM-DD' | '', to: 'YYYY-MM-DD' | '', doctor: (للإدارة فقط) }
 * الطبيب يرى طلباته فقط. الطلبات المرفوضة لا تدخل في الإجمالي.
 * الكمية = المعتمدة إن وُجدت وإلا المطلوبة، والسعر من كتالوج الأصناف.
 */
function getDoctorReport_(user, opts) {
  opts = opts || {};
  const isDoctor = user.screen === 'doctor';
  const doctor = isDoctor ? '' : str_(opts.doctor);
  if (!isDoctor && !doctor) throw new Error('ERR_REQUIRED');
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  if (from && to && from > to) throw new Error('ERR_BAD_RANGE');
  const cat = {};
  getCatalog_(true).forEach(function (c) { cat[c.name.toLowerCase()] = c; });
  const badPrices = {};
  const byReq = itemsByRequest_();
  const docNames = isDoctor ? (doctorNamesFor_(user).length ? doctorNamesFor_(user) : [user.name]) : [doctor];
  // نفس نسبة المالية («الحسبة على الأطباء»): الطلب يُحسب على من يُفوتر عليه (طبيب البوكس، أو الطبيب الثابت للعيادة)
  const bill = billingIndex_();
  const reqs = queryRequests_({}).filter(function (r) {
    if (isOff_(r.status)) return false;
    if (docNames.indexOf(billedTo_(r, bill)) === -1) return false;
    const ms = periodMs_(r);
    return (!from || ms >= from.getTime()) && (!to || ms <= to.getTime());
  });
  const top = {};
  const sum = { requests: 0, lines: 0, qty: 0, total: 0, unpriced: 0, hidden: 0, notCharged: 0 };
  // لكل نوع (ماتيريال / مستهلك / أدوات): الكمية الصافية وقيمتها الكاملة (للنسبة من البوكس) وما يُحسب منها
  const byType = {};
  const pending = []; // معتمد لم يُستلم بعد: لا يُحسب الآن، يُحسب عند استلامه
  let pendingValue = 0;
  const docRec = allDoctors_().filter(function (d) { return d.name === docNames[0]; })[0];
  const charge = docRec ? docRec.charge : CHARGE_DEFAULT_;
  const rows = reqs.map(function (r) {
    const items = (byReq[r.id] || []).map(function (it) {
      const name = str_(it.ItemName);
      const c = cat[name.toLowerCase()] || {};
      const qty = receivedQty_(it); // المستلم فعلاً — ما لم يصل أو رُفض عند الاستلام لا يُحسب
      const returned = returnedQty_(it);
      const ty = c.asset ? 'عهدة' : (c.type || ITEM_TYPES_[0]);
      const waiting = r.status === ST.RECEIVED ? 0 : Math.max(0, targetQty_(it) - grossReceivedQty_(it));
      if (waiting && !c.asset) { const pv = c.priceHidden ? 0 : round2_(waiting * unitPrice_(it, Number(c.price) || 0)); pendingValue = round2_(pendingValue + pv); pending.push({ id: r.id, date: r.submittedAt || r.date, item: name, type: ty, qty: waiting, value: c.priceHidden ? null : pv }); }
      if (!qty && !returned) return null;
      const hidden = !!c.priceHidden; // السعر خارج صلاحية الطبيب: لا يظهر ولا يدخل في الإجمالي
      // نوع لا يُحسب على هذا الطبيب (حسبة المالية): يظهر في التقرير بلا قيمة
      const off = !c.asset && !charged_(charge, c.type);
      if (off) sum.notCharged++;
      // العهدة لا تُحسب هنا كمستهلك: قيمتها في قسم «العهدة المصروفة عليه» (مرة واحدة)
      const price = c.asset || hidden || off ? 0 : unitPrice_(it, Number(c.price) || 0); // سعر الاستلام المثبّت
      const total = round2_(qty * price);
      const fullValue = c.asset || hidden ? 0 : round2_(qty * unitPrice_(it, Number(c.price) || 0)); // القيمة الكاملة ولو لا تُحسب عليه (للنسبة)
      if (!c.asset) {
        const b = byType[ty] || (byType[ty] = { type: ty, lines: 0, qty: 0, value: 0, charged: 0 });
        b.lines++; b.qty += qty; b.value = round2_(b.value + fullValue); b.charged = round2_(b.charged + total);
      }
      if (hidden) sum.hidden++;
      else if (!price && !c.asset && !off) sum.unpriced++;
      if (c.priceIssue) badPrices[name] = c.priceIssue;
      const k = name.toLowerCase();
      top[k] = top[k] || (hidden ? { item: name, qty: 0, priceHidden: true } : { item: name, qty: 0, total: 0 });
      top[k].qty += qty; if (!hidden) top[k].total = round2_(top[k].total + total);
      sum.lines++; sum.qty += qty;
      const base = { item: name, commercial: c.commercial || '', category: c.category || '', type: ty, requestedQty: Math.floor(num_(it.RequestedQty) || 0), approvedQty: targetQty_(it),
        qty: qty, returnedQty: returned, receivedQty: grossReceivedQty_(it), company: !!c.asset, notCharged: off };
      return hidden ? Object.assign(base, { priceHidden: true }) : Object.assign(base, { price: price, unitPrice: unitPrice_(it, Number(c.price) || 0), total: total, value: fullValue });
    }).filter(Boolean);
    const total = round2_(items.reduce(function (a, i) { return a + (i.total || 0); }, 0));
    if (items.length) sum.requests++;
    sum.total = round2_(sum.total + total);
    return { id: r.id, date: r.submittedAt || r.date, clinic: r.clinic, branch: r.branch, type: r.type, status: r.status, orderedBy: r.doctor, nurse: r.nurse, items: items, total: total };
  }).filter(function (r) { return r.items.length; }).sort(function (a, b) { return toMs_(a.date) - toMs_(b.date); });
  // نسبة كل نوع من البوكس: بالقيمة وبالكمية (من كل المستلم الصافي، ما يُحسب وما لا يُحسب)
  const allV = Object.keys(byType).reduce(function (a, k) { return a + byType[k].value; }, 0), allQ = Object.keys(byType).reduce(function (a, k) { return a + byType[k].qty; }, 0);
  const types = Object.keys(byType).map(function (k) { const b = byType[k]; b.valueShare = allV ? Math.round(b.value / allV * 1000) / 10 : 0; b.qtyShare = allQ ? Math.round(b.qty / allQ * 1000) / 10 : 0; return b; })
    .sort(function (a, b) { return (a.type === ITEM_TYPES_[1] ? 0 : 1) - (b.type === ITEM_TYPES_[1] ? 0 : 1) || b.value - a.value; });
  const billing = bill.doctors[docNames[0]] || {};
  // العهدة المصروفة على الطبيب (من التموين مباشرة أو من طلباته) — حسب تاريخ الصرف في الفترة
  const showCost = priceVisible_();
  const custody = read_('Assets').rows.map(mapAsset_).filter(function (a) {
    if (!a.id || !a.doctor || docNames.indexOf(a.doctor) === -1) return false;
    const ms = toMs_(a.issuedAt);
    return (!from || ms >= from.getTime()) && (!to || ms <= to.getTime());
  }).map(function (a) {
    const o = { id: a.id, item: a.item, serial: a.serial, clinic: a.clinic, qty: a.qty, status: a.status, issuedAt: a.issuedAt, request: a.request.split('#')[0] };
    if (showCost) o.cost = round2_(a.cost * a.qty);
    return o;
  }).sort(function (a, b) { return toMs_(a.issuedAt) - toMs_(b.issuedAt); });
  sum.custodyUnits = custody.reduce(function (x, a) { return x + a.qty; }, 0);
  if (showCost) sum.custodyTotal = round2_(custody.reduce(function (x, a) { return x + (a.cost || 0); }, 0));
  return {
    doctor: isDoctor ? user.name : doctor, charge: charge, custody: custody, types: types, basis: billing.basis || '', basisClinic: billing.clinic || '',
    pending: NO_PRICES_ ? pending.map(function (x) { return Object.assign({}, x, { value: null }); }) : pending, pendingValue: NO_PRICES_ ? null : pendingValue,
    from: from, to: to, generatedAt: new Date(), rows: rows, summary: sum,
    badPrices: Object.keys(badPrices).map(function (k) { return { item: k, issue: badPrices[k] }; }),
    top: Object.keys(top).map(function (k) { return top[k]; }).sort(function (a, b) { return (NO_PRICES_ ? 0 : (b.total || 0) - (a.total || 0)) || b.qty - a.qty; }).slice(0, 8)
  };
}

/**
 * إحصائيات الجودة والإدارة لفترة (من/إلى) وفرع اختياري:
 * ملخص + حسب الطبيب + حسب الفرع + حسب العيادة + الأصناف الأعلى قيمة + توزيع الحالات.
 * القيمة = الكمية المعتمدة (أو المطلوبة) × سعر الكتالوج، ولا تُحسب قيمة المرفوض.
 */
/**
 * الطارئ والشهري: كل طلبات الشهر (بدون الملغاة) مع أصنافها — الواجهة تجمعها حسب الطبيب / العيادة / الفرع
 * month = YYYY-MM (فارغ = كل الأشهر) · branch اختياري
 */
function getTypeReport_(user, p) {
  p = p || {};
  const month = /^\d{4}-\d{2}$/.test(str_(p.month)) ? str_(p.month) : '', branch = str_(p.branch);
  const items = {};
  read_('RequestItems').rows.forEach(function (r) {
    const q = targetQty_(r); if (!(q > 0)) return;
    (items[str_(r.RequestID)] = items[str_(r.RequestID)] || []).push({ n: str_(r.ItemName), q: q });
  });
  const rows = [];
  requestRows_().forEach(function (row) {
    const r = mapRequest_(row);
    if (!r.type || r.status === ST.CANCELLED) return;
    const at = r.submittedAt || r.date, day = at ? riyadh_(toMs_(at)) : '';
    const om = r.orderMonth || day.slice(0, 7);
    if (month && om !== month) return;
    if (branch && r.branch !== branch) return;
    rows.push({ id: r.id, date: day, month: om, type: r.type, exempt: r.exempt, status: r.status, doctor: r.doctor, clinic: r.clinic,
      branch: r.branch, nurse: r.nurse, department: r.department, items: items[r.id] || [] });
  });
  return { month: month, branch: branch, rows: rows };
}
function getStatsReport_(user, opts) {
  opts = opts || {};
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  if (from && to && from > to) throw new Error('ERR_BAD_RANGE');
  const branch = str_(opts.branch);
  const cat = {}, badPrices = [];
  const ctype = {};
  const isAsset = {};
  getCatalog_(true).forEach(function (c) {
    if (c.asset) isAsset[c.name.toLowerCase()] = true;
    ctype[c.name.toLowerCase()] = c.type || ITEM_TYPES_[0];
    cat[c.name.toLowerCase()] = c.asset ? 0 : (Number(c.price) || 0); // العهدة لا تُحسب على الطبيب/العيادة كمستهلك
    if (c.priceIssue) badPrices.push({ item: c.name, issue: c.priceIssue });
  });
  const byReq = itemsByRequest_();
  const seenId = {}; // رقم طلب مكرر (استيراد قديم): أصنافه مربوطة بالرقم فتُحسب مرة واحدة لا مرتين
  const reqs = queryRequests_({}).filter(function (r) {
    if (branch && r.branch !== branch) return false;
    if (seenId[r.id]) return false;
    seenId[r.id] = true;
    const ms = periodMs_(r);
    return (!from || ms >= from.getTime()) && (!to || ms <= to.getTime());
  });
  const H = 36e5;
  function hrs(a, b) { const x = toMs_(a), y = toMs_(b); return x && y && y >= x ? (y - x) / H : null; }
  function bucket() { return { requests: 0, approved: 0, rejected: 0, cancelled: 0, pending: 0, received: 0, valued: 0, emergency: 0, value: 0, qty: 0, approvalHrs: [], fulfilHrs: [] }; }
  function avg(a) { return a.length ? round1_(a.reduce(function (x, y) { return x + y; }, 0) / a.length) : null; }
  const sum = bucket(), byDoc = {}, byBranch = {}, byClinic = {}, items = {}, statuses = {};
  const bill = billingIndex_(), byBill = {};
  const docLines = {}; // الأصناف المكوّنة لقيمة كل طبيب
  const byDocBranch = {}; // صرف كل طبيب في كل فرع (مستهلك / ماتيريال) — ما يُحسب عليه فقط
  const byDocBr2 = {}; // نفس الحسبة لكل طبيب في كل فرع (للتصدير)
  const byDocType = {}; // لكل طبيب (من يُفوتر عليه): الماتيريال / المستهلك / الأدوات — الكمية الصافية المستلمة وقيمتها، يُحسب أو لا
  let partial = 0;
  const docCharge = {};
  allDoctors_().forEach(function (d) { docCharge[d.name] = d.charge; });
  reqs.forEach(function (r) {
    let value = 0, qty = 0, billValue = 0, billQty = 0;
    const who = isOff_(r.status) ? '' : billedTo_(r, bill);
    if (!isOff_(r.status)) {
      (byReq[r.id] || []).forEach(function (it) {
        // القيمة على المستلم فعلاً فقط: ما لم يصل أو رُفض عند الاستلام لا يُحسب
        const q = receivedQty_(it), n = str_(it.ItemName), k = n.toLowerCase(), v = round2_(q * unitPrice_(it, cat[k] || 0));
        value += v; qty += q;
        if (!who || charged_(docCharge[who], ctype[k])) { billValue += v; billQty += q; } // حسبة الطبيب: ما لا يُحسب عليه لا يدخل حسابه
        if (who && q && !isAsset[k]) {
          const dt = byDocType[who] || (byDocType[who] = { name: who, requests: {}, material: { qty: 0, value: 0, lines: 0 }, consumable: { qty: 0, value: 0, lines: 0 }, tools: { qty: 0, value: 0, lines: 0 } });
          const tk2 = ctype[k] === ITEM_TYPES_[1] ? 'material' : ctype[k] === ITEM_TYPES_[2] || ctype[k] === ITEM_TYPES_[3] ? 'tools' : 'consumable';
          dt[tk2].qty += q; dt[tk2].value = round2_(dt[tk2].value + v); dt[tk2].lines++; dt.requests[r.id] = true;
          if (charged_(docCharge[who], ctype[k])) { const ek = isEmergencyType_(r.type) ? 'chargedE' : 'chargedM'; dt[ek] = round2_((dt[ek] || 0) + v); }
          const bk2 = who + '|' + (r.branch || '—'), db2 = byDocBr2[bk2] || (byDocBr2[bk2] = { name: who, branch: r.branch || '—', items: {}, requests: {}, material: { qty: 0, value: 0 }, consumable: { qty: 0, value: 0 }, tools: { qty: 0, value: 0 }, charged: 0 });
          db2[tk2].qty += q; db2[tk2].value = round2_(db2[tk2].value + v); db2.items[n] = true; db2.requests[r.id] = true;
          if (charged_(docCharge[who], ctype[k])) db2.charged = round2_(db2.charged + v);
        }
        if (who && v && charged_(docCharge[who], ctype[k])) {
          const db = byDocBranch[who] || (byDocBranch[who] = {});
          const cell = db[r.branch || '—'] || (db[r.branch || '—'] = { consumable: 0, material: 0, tools: 0 });
          const tk = ctype[k] === ITEM_TYPES_[1] ? 'material' : ctype[k] === ITEM_TYPES_[2] || ctype[k] === ITEM_TYPES_[3] ? 'tools' : 'consumable'; // الأجهزة مع الأدوات
          cell[tk] = round2_(cell[tk] + v);
        }
        items[k] = items[k] || { item: n, qty: 0, value: 0, requests: 0 };
        items[k].qty += q; items[k].value = round2_(items[k].value + v); items[k].requests++;
        // تفصيل قيمة الطبيب: ما الأصناف التي تكوّنها (للتحقق من سعر خطأ أو كمية كبيرة)
        if (v) {
          const dl = docLines[r.doctor || CLINIC_ONLY_LABEL] || (docLines[r.doctor || CLINIC_ONLY_LABEL] = {});
          const ln = dl[k] || (dl[k] = { item: n, qty: 0, price: cat[k] || 0, value: 0, requests: {}, type: ctype[k] || ITEM_TYPES_[0] });
          ln.qty += q; ln.value = round2_(ln.value + v); ln.requests[r.id] = true;
        }
      });
    }
    const approvalH = r.backdated ? null : r.approvedAt || r.status === ST.REJECTED ? hrs(r.reviewAt || r.submittedAt, r.reviewedAt || r.approvedAt) : null;
    const fulfilH = r.backdated ? null : hrs(r.submittedAt, r.sentAt);
    if (r.sentQty > 0 && r.remainingQty > 0) partial++;
    if (!isOff_(r.status)) {
      const bk = who || '';
      const e = byBill[bk] || (byBill[bk] = { name: who, basis: who && bill.doctors[who] ? bill.doctors[who].basis : '', clinic: who && bill.doctors[who] ? bill.doctors[who].clinic : '',
        charge: who ? docCharge[who] || CHARGE_DEFAULT_ : '', requests: 0, value: 0, qty: 0 });
      e.requests++; e.value = round2_(e.value + round2_(billValue)); e.qty += billQty;
    }
    statuses[r.status] = (statuses[r.status] || 0) + 1;
    [sum, byDoc[r.doctor || CLINIC_ONLY_LABEL] = byDoc[r.doctor || CLINIC_ONLY_LABEL] || bucket(), byBranch[r.branch || '—'] = byBranch[r.branch || '—'] || bucket(),
      byClinic[clinicKey_(r.clinic, r.branch)] = byClinic[clinicKey_(r.clinic, r.branch)] || bucket()].forEach(function (b) {
      b.requests++;
      if (r.status === ST.REJECTED) b.rejected++;
      else if (r.status === ST.CANCELLED) b.cancelled++;
      else if (r.cleared && r.needsReview) b.approved++;
      if (r.awaitingDoctor) b.pending++;
      if (r.status === ST.RECEIVED) b.received++;
      if (r.type === 'طارئ') b.emergency++;
      b.value = round2_(b.value + value); b.qty += qty; if (value > 0) b.valued++;
      if (approvalH !== null) b.approvalHrs.push(approvalH);
      if (fulfilH !== null) b.fulfilHrs.push(fulfilH);
    });
  });
  function out(name, b) {
    return {
      name: name, requests: b.requests, approved: b.approved, rejected: b.rejected, pending: b.pending, received: b.received,
      emergency: b.emergency, cancelled: b.cancelled, value: b.value, qty: b.qty, avgValue: b.valued ? round2_(b.value / b.valued) : 0, // متوسط الطلبات المستلمة
      avgApprovalHrs: avg(b.approvalHrs), avgFulfilHrs: avg(b.fulfilHrs),
      rejectRate: b.requests ? Math.round(b.rejected / b.requests * 100) : 0
    };
  }
  /** أكبر 5 أصناف في قيمة الطبيب + علامة «تحقق»: صنف واحد يكوّن 40% أو أكثر، أو مستهلك سعر الوحدة فيه 1000 أو أكثر */
  function topLines(name, total) {
    return Object.keys(docLines[name] || {}).map(function (k) { return docLines[name][k]; })
      .sort(function (a, b) { return b.value - a.value; }).slice(0, 5)
      .map(function (l) {
        const share = total ? Math.round(l.value / total * 100) : 0;
        return { item: l.item, qty: l.qty, price: l.price, value: l.value, share: share, requests: Object.keys(l.requests),
          check: share >= 40 || (l.type === ITEM_TYPES_[0] && l.price >= 1000) };
      });
  }
  // بدون أسعار: الترتيب بعدد الطلبات والكمية (لا يكشف ترتيب القيمة)
  function list(m) { return Object.keys(m).map(function (k) { return out(k, m[k]); }).sort(function (a, b) { return (NO_PRICES_ ? 0 : b.value - a.value) || b.requests - a.requests || b.qty - a.qty; }); }
  return {
    from: from, to: to, branch: branch, generatedAt: new Date(),
    summary: Object.assign(out('', sum), { partial: partial }),
    doctors: list(byDoc).map(function (d) { d.top = topLines(d.name, d.value); return d; }), branches: list(byBranch), clinics: list(byClinic), statuses: statuses, badPrices: badPrices,
    billing: Object.keys(byBill).map(function (k) { return byBill[k]; }).sort(function (a, b) { return (a.name ? 0 : 1) - (b.name ? 0 : 1) || b.value - a.value; }),
    docBranches: NO_PRICES_ ? { branches: [], rows: [] } : docBranches_(byDocBranch, docCharge), // مبالغ فقط: لا تظهر لمن لا يرى الأسعار
    // حسبة الأطباء للفترة: كم ماتيريال وكم مستهلك على كل طبيب (المستلم الصافي) وما يُحسب عليه حسب الإعدادات (الافتراضي: الماتيريال)
    docTypes: Object.keys(byDocType).map(function (n) {
      const d = byDocType[n], ch = docCharge[n] || CHARGE_DEFAULT_;
      const charged = round2_((charged_(ch, ITEM_TYPES_[1]) ? d.material.value : 0) + (charged_(ch, ITEM_TYPES_[0]) ? d.consumable.value : 0) + (charged_(ch, ITEM_TYPES_[2]) ? d.tools.value : 0));
      const o = { name: n, charge: ch, requests: Object.keys(d.requests).length, material: d.material, consumable: d.consumable, tools: d.tools, charged: charged, chargedM: d.chargedM || 0, chargedE: d.chargedE || 0 };
      if (NO_PRICES_) { ['material', 'consumable', 'tools'].forEach(function (k) { o[k] = { qty: d[k].qty, lines: d[k].lines }; }); delete o.charged; delete o.chargedM; delete o.chargedE; }
      return o;
    }).sort(function (a, b) { return (b.charged || 0) - (a.charged || 0) || b.material.qty - a.material.qty; }),
    docTypesByBranch: Object.keys(byDocBr2).map(function (k) {
      const d = byDocBr2[k], o = { name: d.name, branch: d.branch, charge: docCharge[d.name] || CHARGE_DEFAULT_, items: Object.keys(d.items).length, requests: Object.keys(d.requests).length,
        material: d.material, consumable: d.consumable, tools: d.tools, charged: d.charged };
      if (NO_PRICES_) { ['material', 'consumable', 'tools'].forEach(function (x) { o[x] = { qty: d[x].qty }; }); delete o.charged; }
      return o;
    }).sort(function (a, b) { return a.name.localeCompare(b.name) || a.branch.localeCompare(b.branch); }),
    topItems: Object.keys(items).map(function (k) { return items[k]; }).sort(function (a, b) { return (NO_PRICES_ ? 0 : b.value - a.value) || b.qty - a.qty; }).slice(0, 12)
  };
}

/** جدول المالية: صرف كل طبيب في كل فرع منفصلاً + إجماليه في كل الفروع */
function docBranches_(m, docCharge) {
  const branches = [];
  Object.keys(m).forEach(function (d) { Object.keys(m[d]).forEach(function (b) { if (branches.indexOf(b) === -1) branches.push(b); }); });
  branches.sort();
  const rows = Object.keys(m).map(function (d) {
    const row = { name: d, charge: docCharge[d] || CHARGE_DEFAULT_, cells: {}, consumable: 0, material: 0, tools: 0, total: 0 };
    branches.forEach(function (b) {
      const c = m[d][b];
      if (!c) return;
      const tl = c.tools || 0;
      row.cells[b] = { consumable: c.consumable, material: c.material, tools: tl, total: round2_(c.consumable + c.material + tl) };
      row.consumable = round2_(row.consumable + c.consumable); row.material = round2_(row.material + c.material); row.tools = round2_(row.tools + tl);
    });
    row.total = round2_(row.consumable + row.material + row.tools);
    return row;
  }).sort(function (a, b) { return b.total - a.total || (a.name < b.name ? -1 : 1); });
  return { branches: branches, rows: rows };
}

/* =====================================================================
 *  الحسبة المالية للطبيب (عمود Billing في Doctors):
 *  «عيادة» = طبيب ثابت في عيادته (أول عيادة في عمود Clinic): كل مستهلكات عيادته تُحسب عليه
 *  «بوكس» (الافتراضي) = يُحسب عليه ما يُطلب باسمه فقط، في أي عيادة
 *  كل طلب يُحسب مرة واحدة: طبيب البوكس صاحب الطلب ← وإلا الطبيب الثابت في العيادة ← وإلا صاحب الطلب ← وإلا بلا طبيب
 * ===================================================================== */
function billingIndex_() {
  if (MEMO_.bill) return MEMO_.bill;
  const doctors = {}, fixed = {};
  allDoctors_().forEach(function (d) {
    const clinic = d.billing === 'clinic' ? str_(d.clinic).split(/[,،]/)[0].trim() : '';
    doctors[d.name] = { basis: d.billing, clinic: clinic };
    if (clinic && !fixed[clinic]) fixed[clinic] = d.name;
  });
  return (MEMO_.bill = { doctors: doctors, fixed: fixed });
}
function billedTo_(r, bill) {
  const d = r.doctor && bill.doctors[r.doctor];
  if (d && d.basis === 'box') return r.doctor;
  return bill.fixed[r.clinic] || r.doctor || '';
}

/* =====================================================================
 *  الأطباء — مباشر: الطلبات المفتوحة لكل طبيب حسب المرحلة (للجودة والتنفيذي)
 * ===================================================================== */
const LIVE_COLS_ = ['review', 'new', 'approved', 'prep', 'sent'];
function liveCol_(r) {
  if (r.status === ST.REVIEW) return 'review';
  if (r.status === ST.NEW) return 'new';
  if (r.status === ST.APPROVED) return 'approved';
  if ([ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV].indexOf(r.status) !== -1) return 'prep';
  if (r.status === ST.SENT) return 'sent';
  return '';
}
function getDoctorsLive_(user) {
  const rows = {};
  const now = Date.now();
  queryRequests_({}).forEach(function (r) {
    const col = liveCol_(r);
    if (!col) return;
    const key = r.doctor || ('#' + r.clinic + '|' + r.branch);
    const row = rows[key] || (rows[key] = { doctor: r.doctor, clinic: r.clinic, branch: r.branch, clinics: [], total: 0, late: 0, oldestHrs: 0, ids: {} });
    if (row.clinics.indexOf(r.clinic) === -1) row.clinics.push(r.clinic);
    (row.ids[col] = row.ids[col] || []).push(r.id);
    row.total++;
    if (r.overdue) row.late++;
    const h = (now - toMs_(r.submittedAt || r.date)) / 36e5;
    if (h > row.oldestHrs) row.oldestHrs = round1_(h);
  });
  const list = Object.keys(rows).map(function (k) { rows[k].count = rows[k].total; return rows[k]; })
    .sort(function (a, b) { return b.late - a.late || b.total - a.total || b.oldestHrs - a.oldestHrs; });
  const totals = {};
  LIVE_COLS_.forEach(function (c) { totals[c] = list.reduce(function (s, x) { return s + (x.ids[c] || []).length; }, 0); });
  return { at: new Date(), cols: LIVE_COLS_, totals: totals, rows: list };
}

/* =====================================================================
 *  استبيان الأطباء: دورة كل SurveyEveryDays (افتراضياً 50) يوماً تبقى مفتوحة SurveyOpenDays (10) أيام
 *  تبدأ من SurveyStart (يُكتب تلقائياً يوم التجهيز). الأسئلة من تبويب SurveyQuestions، وتُثبَّت لكل دورة عند فتحها
 *  فتعديلها يطبَّق من الدورة التالية. الإجابات باسم الطبيب، والنتائج لمن لديه صلاحية «الاستبيان» (الجودة والتنفيذي)
 * ===================================================================== */
const SURVEY_DEFAULT_ = [
  ['Q1', 'سهولة استخدام الموقع', 'Ease of using the system', 'stars', 'الموقع'],
  ['Q2', 'سرعة فتح الموقع والدخول', 'Speed of opening and signing in', 'stars', 'الموقع'],
  ['Q3', 'وضوح متابعة حالة طلباتك', 'Clarity of tracking your requests', 'stars', 'الموقع'],
  ['Q4', 'سهولة مراجعة الطلب واعتماده', 'Ease of reviewing and approving requests', 'stars', 'الطلبات'],
  ['Q5', 'اكتمال الإرساليات ودقة الكميات', 'Complete shipments and accurate quantities', 'stars', 'الإرساليات'],
  ['Q6', 'الالتزام بموعد توصيل الإرساليات', 'On-time delivery of shipments', 'stars', 'الإرساليات'],
  ['Q7', 'حالة البوكس والتغليف عند الوصول', 'Box and packaging condition on arrival', 'stars', 'الإرساليات'],
  ['Q8', 'جودة أعمال المعمل', 'Quality of lab work', 'stars', 'المعمل'],
  ['Q9', 'التزام المعمل بموعد التسليم', 'Lab on-time delivery', 'stars', 'المعمل'],
  ['Q10', 'سرعة استجابة التموين لملاحظاتك', 'Procurement response to your notes', 'stars', 'التواصل'],
  ['Q11', 'التواصل مع التمريض في عيادتك', 'Communication with your clinic nursing', 'stars', 'التواصل'],
  ['Q12', 'ما مدى احتمال أن توصي بالنظام لزميل؟', 'How likely are you to recommend the system to a colleague?', 'nps', 'الرضا العام'],
  ['Q13', 'ما أكثر شيء يزعجك حالياً؟', 'What bothers you most right now?', 'text', 'ملاحظات', 'لا'],
  ['Q14', 'اقتراحك للتحسين', 'Your suggestion for improvement', 'text', 'ملاحظات', 'لا']
];
function seedSurvey_() {
  if (!read_('SurveyQuestions').rows.some(function (r) { return str_(r.QID); })) {
    SURVEY_DEFAULT_.forEach(function (q, i) {
      append_('SurveyQuestions', { QID: q[0], Question: q[1], QuestionEn: q[2], Type: q[3], Section: q[4], Required: q[5] || 'نعم', Active: 'نعم', Order: i + 1 });
    });
  }
  const every = surveyNum_('SurveyEveryDays', 50, 7, 365);
  const t = read_('Settings');
  const row = t.rows.filter(function (r) { return str_(r.Key) === 'SurveyStart'; })[0];
  if (!row) {
    // أول دورة بعد 50 يوماً من التحديث (لا يظهر الاستبيان فوراً)
    append_('Settings', { Key: 'SurveyStart', Value: "'" + riyadh_(Date.now() + every * 864e5), Notes: SURVEY_START_NOTE_ });
    return;
  }
  // تحديث سابق كتب تاريخ اليوم تلقائياً: نؤجّل أول دورة 50 يوماً (إن لم يُجب أحد بعد ولم يعدّله الأدمن)
  if (str_(row.Notes) === 'تاريخ أول دورة لاستبيان الأطباء (YYYY-MM-DD)' && !read_('SurveyResponses').rows.some(function (r) { return str_(r.Cycle); })) {
    let v = row.Value; if (v instanceof Date) v = riyadh_(v.getTime());
    v = str_(v).replace(/^'/, '').slice(0, 10);
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T00:00:00+03:00').getTime() : Date.now();
    setCells_(t, row, { Value: "'" + riyadh_(ms + every * 864e5), Notes: SURVEY_START_NOTE_ });
  }
}
const SURVEY_START_NOTE_ = 'تاريخ أول دورة لاستبيان الأطباء (YYYY-MM-DD) — افتراضياً بعد 50 يوماً من التحديث';
function surveyNum_(key, def, min, max) { const n = Math.floor(num_(getSetting_(key, def))); return n >= min && n <= max ? n : def; }
/** الدورة الحالية: { id, n, opens, closes, open } — n يبدأ من 1 */
function surveyCycle_(nowMs) {
  if (MEMO_.svc && !nowMs) return MEMO_.svc;
  let st = getSetting_('SurveyStart', '');
  if (st instanceof Date) st = riyadh_(st.getTime());
  st = str_(st).replace(/^'/, '').slice(0, 10);
  const every = surveyNum_('SurveyEveryDays', 50, 7, 365), openDays = Math.min(surveyNum_('SurveyOpenDays', 10, 1, 60), every);
  const start = /^\d{4}-\d{2}-\d{2}$/.test(st) ? new Date(st + 'T00:00:00+03:00').getTime() : NaN;
  const now = nowMs || Date.now();
  let out;
  if (isNaN(start) || now < start || str_(getSetting_('SurveyEnabled', 'نعم')) === 'لا') out = { id: '', n: 0, open: false, every: every, openDays: openDays };
  else {
    const n = Math.floor((now - start) / (every * 864e5));
    const opens = start + n * every * 864e5, closes = opens + openDays * 864e5;
    out = { id: 'S' + (n + 1) + '-' + riyadh_(opens), n: n + 1, opens: new Date(opens), closes: new Date(closes), open: now < closes, every: every, openDays: openDays };
  }
  if (!nowMs) MEMO_.svc = out;
  return out;
}
function surveyQuestions_(cycleId) {
  const live = function () {
    return read_('SurveyQuestions').rows.filter(function (r) { return str_(r.QID) && str_(r.Question) && !/^(لا|no|0|false)$/i.test(str_(r.Active)); })
      .sort(function (a, b) { return (num_(a.Order) || 999) - (num_(b.Order) || 999); })
      .map(function (r) {
        const ty = /nps|0.?10/i.test(str_(r.Type)) ? 'nps' : /text|نص/i.test(str_(r.Type)) ? 'text' : 'stars';
        return { id: str_(r.QID), q: str_(r.Question), qEn: str_(r.QuestionEn), type: ty, section: str_(r.Section), required: !/^(لا|no|0|false)$/i.test(str_(r.Required)) };
      });
  };
  if (!cycleId) return live();
  // تثبيت أسئلة الدورة أول مرة تُفتح فيها (التعديل في الشيت يطبَّق من الدورة التالية)
  const props = PropertiesService.getScriptProperties(), key = 'survey:q:' + cycleId;
  let saved = null;
  try { saved = JSON.parse(props.getProperty(key) || 'null'); } catch (e) { saved = null; }
  if (saved && saved.length) return saved;
  const qs = live();
  try { props.setProperty(key, JSON.stringify(qs)); } catch (e) { /* حجم كبير — نستخدم الحالية */ }
  return qs;
}
function surveyDone_(cycleId, userName) {
  return !!cycleId && read_('SurveyResponses').rows.some(function (r) { return str_(r.Cycle) === cycleId && str_(r.User) === userName; });
}
function getMySurvey_(user) {
  const c = surveyCycle_();
  if (!c.open) return { open: false };
  return { open: true, cycle: c.id, n: c.n, closes: c.closes, done: surveyDone_(c.id, user.name), questions: surveyQuestions_(c.id) };
}
/** الطبيب المرتبط بالحساب وفرعه (للنتائج حسب الفرع) */
function surveyDoctorInfo_(u) {
  const names = Object.keys(doctorAccounts_()).filter(function (n) { return doctorAccounts_()[n] === u.name; });
  const d = allDoctors_().filter(function (x) { return names.indexOf(x.name) !== -1; })[0];
  const cl = d ? str_(d.clinic).split(/[,،]/)[0].trim() : '';
  return { doctor: d ? d.name : (u.doctorName || u.name), branch: str_(u.branch) || (cl ? clinicBranch_(cl) : '') };
}
function submitSurvey_(user, answers) {
  answers = answers || {};
  const c = surveyCycle_();
  if (!c.open) throw new Error('ERR_SURVEY_CLOSED');
  const qs = surveyQuestions_(c.id);
  const rowsOut = qs.map(function (q) {
    const v = answers[q.id];
    if (q.type === 'text') {
      const txt = clean_(v, 1000);
      if (q.required && !txt) throw new Error('ERR_SURVEY_REQUIRED');
      return { q: q, score: '', text: txt };
    }
    const n = v === '' || v === null || v === undefined ? NaN : Number(v);
    const ok = q.type === 'nps' ? n >= 0 && n <= 10 : n >= 1 && n <= 5;
    if (!(ok && Math.floor(n) === n)) { if (q.required || !isNaN(n)) throw new Error('ERR_SURVEY_REQUIRED'); return { q: q, score: '', text: '' }; }
    return { q: q, score: n, text: '' };
  });
  let dup = false;
  withLock_(function () {
    resetMemo_();
    if (surveyDone_(c.id, user.name)) { dup = true; return; }
    const info = surveyDoctorInfo_(getUsers_().filter(function (u) { return u.name === user.name; })[0] || { name: user.name });
    const now = new Date();
    rowsOut.forEach(function (x) {
      if (x.score === '' && !x.text) return;
      append_('SurveyResponses', { Timestamp: now, Cycle: c.id, User: user.name, Doctor: info.doctor, Branch: info.branch, QID: x.q.id, Question: x.q.q, Score: x.score, Answer: x.text });
    });
    // إجابة فارغة كلها (أسئلة اختيارية فقط) تُسجَّل بسطر حتى لا يظهر الاستبيان مرة أخرى
    if (!rowsOut.some(function (x) { return x.score !== '' || x.text; })) append_('SurveyResponses', { Timestamp: now, Cycle: c.id, User: user.name, Doctor: info.doctor, Branch: info.branch });
  });
  if (!dup) logAction_('', 'استبيان الأطباء ' + c.id, user.name);
  return { ok: true, duplicate: dup };
}
function getSurveyResults_(user, cycleId) {
  const cur = surveyCycle_();
  const all = read_('SurveyResponses').rows.filter(function (r) { return str_(r.Cycle); });
  const cycles = [];
  all.forEach(function (r) { const c = str_(r.Cycle); if (cycles.indexOf(c) === -1) cycles.push(c); });
  if (cur.id && cycles.indexOf(cur.id) === -1) cycles.push(cur.id);
  const order = function (c) { return Number((/^S(\d+)/.exec(c) || [0, 0])[1]); };
  cycles.sort(function (a, b) { return order(b) - order(a); });
  const sel = cycles.indexOf(str_(cycleId)) !== -1 ? str_(cycleId) : (cycles[0] || '');
  const doctors = getUsers_().filter(function (u) { return u.screen === 'doctor'; }).map(function (u) { const i = surveyDoctorInfo_(u); return { user: u.name, doctor: i.doctor, branch: i.branch, email: !!u.email }; })
    .filter(function (d) { return inScope_(d.branch) || !d.branch; });
  const rows = all.filter(function (r) { return str_(r.Cycle) === sel && (inScope_(str_(r.Branch)) || !str_(r.Branch)); });
  const qs = sel ? surveyQuestions_(sel) : surveyQuestions_('');
  const by = {};
  rows.forEach(function (r) {
    const u = str_(r.User);
    const e = by[u] || (by[u] = { user: u, doctor: str_(r.Doctor), branch: str_(r.Branch), at: r.Timestamp, answers: {} });
    if (str_(r.QID)) e.answers[str_(r.QID)] = str_(r.Answer) || (r.Score === '' ? '' : Number(r.Score));
  });
  const responses = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return toMs_(b.at) - toMs_(a.at); });
  const stats = qs.map(function (q) {
    const vals = responses.map(function (x) { return x.answers[q.id]; }).filter(function (v) { return typeof v === 'number'; });
    const o = { id: q.id, q: q.q, qEn: q.qEn, type: q.type, section: q.section, n: vals.length };
    if (q.type === 'text') { o.texts = responses.filter(function (x) { return x.answers[q.id]; }).map(function (x) { return { doctor: x.doctor, text: x.answers[q.id] }; }); return o; }
    o.avg = vals.length ? round1_(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length) : null;
    if (q.type === 'nps' && vals.length) {
      const pro = vals.filter(function (v) { return v >= 9; }).length, det = vals.filter(function (v) { return v <= 6; }).length;
      o.nps = Math.round((pro - det) / vals.length * 100);
    }
    o.dist = q.type === 'nps' ? [] : [1, 2, 3, 4, 5].map(function (s) { return vals.filter(function (v) { return v === s; }).length; });
    return o;
  });
  const starAvg = function (list) {
    const v = []; list.forEach(function (x) { qs.forEach(function (q) { if (q.type === 'stars' && typeof x.answers[q.id] === 'number') v.push(x.answers[q.id]); }); });
    return v.length ? round1_(v.reduce(function (a, b) { return a + b; }, 0) / v.length) : null;
  };
  const branches = {};
  responses.forEach(function (x) { (branches[x.branch || '—'] = branches[x.branch || '—'] || []).push(x); });
  // الاتجاه: متوسط أسئلة النجوم لكل دورة
  const trend = cycles.slice().reverse().map(function (c) {
    const v = all.filter(function (r) { return str_(r.Cycle) === c && typeof r.Score === 'number' && r.Score >= 1 && r.Score <= 5 && (inScope_(str_(r.Branch)) || !str_(r.Branch)); }).map(function (r) { return r.Score; });
    const people = {}; all.forEach(function (r) { if (str_(r.Cycle) === c) people[str_(r.User)] = 1; });
    return { cycle: c, avg: v.length ? round1_(v.reduce(function (a, b) { return a + b; }, 0) / v.length) : null, responses: Object.keys(people).length };
  });
  const answered = {}; responses.forEach(function (x) { answered[x.user] = true; });
  return {
    current: cur.id ? { id: cur.id, open: cur.open, opens: cur.opens, closes: cur.closes, every: cur.every, openDays: cur.openDays } : null,
    cycles: cycles, cycle: sel, questions: stats, responses: responses, trend: trend,
    total: doctors.length, count: doctors.length, answered: responses.length, avg: starAvg(responses),
    pending: sel === cur.id ? doctors.filter(function (d) { return !answered[d.user]; }) : [],
    branches: Object.keys(branches).map(function (b) { return { branch: b, responses: branches[b].length, avg: starAvg(branches[b]) }; })
  };
}
function remindSurvey_(user, names) {
  const c = surveyCycle_();
  if (!c.open) throw new Error('ERR_SURVEY_CLOSED');
  const list = (Array.isArray(names) ? names : [names]).map(str_).filter(String).slice(0, 200);
  let sent = 0;
  list.forEach(function (n) {
    if (surveyDone_(c.id, n)) return;
    nk_('doc_survey'); if (notifyUser_(n, 'استبيان رضا الأطباء — بانتظارك', 'نرجو تعبئة استبيان الرضا (دقيقتان) من داخل النظام قبل ' + riyadh_(toMs_(c.closes)) + '.\nيظهر لك عند الدخول أعلى صفحتك. شكراً لك.')) sent++;
  });
  logAction_('', 'تذكير استبيان الأطباء (' + list.length + ')', user.name);
  return { sent: sent, total: list.length };
}

/** أسماء الأطباء الذين لهم طلبات (لاختيار التقرير من شاشة الإدارة) */
function getReportDoctors_() {
  const out = [];
  requestRows_().forEach(function (r) { const d = str_(r.Doctor); if (d && out.indexOf(d) === -1) out.push(d); });
  return out.sort();
}

/* =====================================================================
 *  تقارير الجودة والإدارة
 * ===================================================================== */

function getQualityReport_(month) {
  const rows = queryRequests_(month ? { month: month } : {})
    .filter(function (r) { return !r.backdated && toMs_(r.submittedAt) && toMs_(r.sentAt); })
    .map(function (r) {
      return { id: r.id, branch: r.branch, clinic: r.clinic, doctor: r.doctor, type: r.type, status: r.status,
        hours: round1_((toMs_(r.sentAt) - toMs_(r.submittedAt)) / 36e5) };
    });
  const byClinic = {};
  rows.forEach(function (r) { const k = clinicKey_(r.clinic, r.branch); (byClinic[k] = byClinic[k] || []).push(r.hours); });
  const averages = Object.keys(byClinic).map(function (c) {
    const arr = byClinic[c];
    return { clinic: c, avgHours: round1_(arr.reduce(function (a, b) { return a + b; }, 0) / arr.length), count: arr.length };
  }).sort(function (a, b) { return b.avgHours - a.avgHours; });
  return { rows: rows, averages: averages };
}

function getQualityTrend_(monthsBack) {
  monthsBack = Math.min(Math.max(Number(monthsBack) || 6, 1), 24);
  const byMonth = {};
  requestRows_().forEach(function (r) {
    const a = toMs_(r.SubmittedAt), b = toMs_(r.SentAt);
    if (!a || !b || isBackdated_(r)) return;
    const m = monthOf_(r.Date || r.SubmittedAt);
    (byMonth[m] = byMonth[m] || []).push((b - a) / 36e5);
  });
  const now = new Date();
  const out = [];
  for (let i = monthsBack - 1; i >= 0; i--) {
    const m = Utilities.formatDate(new Date(now.getFullYear(), now.getMonth() - i, 15), TZ, 'yyyy-MM');
    const arr = byMonth[m] || [];
    out.push({ month: m, avgHours: arr.length ? round1_(arr.reduce(function (x, y) { return x + y; }, 0) / arr.length) : 0, count: arr.length });
  }
  return out;
}

/**
 * مرحلة الطلب كما في شاشة التموين (نفس procStage في الواجهة) — النظرة العامة تعرض نفس المراحل بنفس الأسماء
 */
function procStage_(r) {
  if (r.status === ST.CANCELLED) return 'cancelled';
  if (r.status === ST.REJECTED) return 'rejected';
  if (r.status === ST.RECEIVED) return 'received';
  if (r.awaitingDoctor) return 'review';
  if (r.sentQty > 0 && r.remainingQty > 0) return 'partial';
  if (r.status === ST.SENT) return r.atBranch ? 'arrived' : 'shipping';
  if ([ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV].indexOf(r.status) !== -1) return 'prep';
  if (!r.doctorApproved) return !r.doctor && r.clinic !== LAB_SUPPLY_ ? 'clinic' : 'review';
  return 'ready';
}
function getExecutiveStats_(user, month) {
  const all = queryRequests_(month ? { month: month } : {});
  const statusCounts = {}, stageCounts = {};
  const typeCounts = {};
  all.forEach(function (r) {
    statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    const sg = procStage_(r);
    stageCounts[sg] = (stageCounts[sg] || 0) + 1;
    typeCounts[r.type] = (typeCounts[r.type] || 0) + 1;
  });

  // الأصناف الأكثر طلباً (بديل تقريبي عن دوران المخزون - النظام لا يتتبع أرصدة المستودع)
  // الكمية = المطلوبة · لا يُحسب الطلب الملغي/المرفوض
  const reqOf = {};
  all.forEach(function (r) { reqOf[r.id] = r; });
  const itemTotals = {}, by = {};
  let shortages = 0;
  read_('RequestItems').rows.forEach(function (r) {
    const q0 = reqOf[str_(r.RequestID)];
    if (!q0) return;
    if (r.ReceivedQty !== '' && r.ReceivedQty !== null) {
      const expected = r.ApprovedQty !== '' && r.ApprovedQty !== null ? Number(r.ApprovedQty) : Number(r.RequestedQty);
      if (Number(r.ReceivedQty) < expected) shortages++;
    }
    if (isOff_(q0.status)) return;
    // «الأكثر طلباً» = الكمية المطلوبة — نفس أساس «أصناف كل طبيب» (اقتراح التموين البديل لا يُعد طلباً من العيادة)
    const q = str_(r.SubstituteOf) ? 0 : Math.max(0, Math.floor(num_(r.RequestedQty) || 0)), n = str_(r.ItemName), k = n.toLowerCase();
    if (!q || !n) return;
    const it = itemTotals[k] || (itemTotals[k] = { name: n, qty: 0, requests: 0 });
    it.qty += q; it.requests++;
    // لكل صنف: من طلبه (الطبيب أو العيادة) وفي أي فرع — للفرز في لوحة الإدارة
    const who = str_(q0.doctor), key = k + '|' + (q0.branch || '') + '|' + (q0.clinic || '') + '|' + who;
    const c = by[key] || (by[key] = { n: n, b: q0.branch || '', c: q0.clinic || '', d: who, q: 0, k: 0 });
    c.q += q; c.k++;
  });
  const topItems = Object.keys(itemTotals)
    .map(function (k) { return itemTotals[k]; })
    .sort(function (a, b) { return b.qty - a.qty || b.requests - a.requests; })
    .slice(0, 8);
  const topItemsBy = Object.keys(by).map(function (k) { return by[k]; });

  const qr = getQualityReport_(month);
  const overallAvg = qr.rows.length
    ? round1_(qr.rows.reduce(function (s, r) { return s + r.hours; }, 0) / qr.rows.length) : 0;
  const recentComments = read_('Comments').rows
    .map(function (r) { return { time: r.Timestamp, requestId: str_(r.RequestID), author: str_(r.Author), role: str_(r.Role), message: str_(r.Message) }; })
    .sort(function (a, b) { return toMs_(b.time) - toMs_(a.time); })
    .slice(0, 10);

  return {
    total: all.length, count: all.length,
    statusCounts: statusCounts, stageCounts: stageCounts,
    typeCounts: typeCounts,
    overallAvgHours: overallAvg,
    byClinic: qr.averages,
    topItems: topItems, topItemsBy: topItemsBy,
    shortages: shortages,
    openComplaints: getComplaints_(user, true).length,
    recentComments: recentComments
  };
}

/* =====================================================================
 *  إدارة المستخدمين والأدوار
 * ===================================================================== */

function getUsers_() {
  const acc = doctorAccounts_();
  const linked = {};
  // اسم الحساب نفسه يُحسب ربطاً فقط إن كان اسم طبيب فعلي (في Doctors أو الطلبات)
  const real = {};
  read_('Doctors').rows.forEach(function (r) { if (str_(r.DoctorName)) real[str_(r.DoctorName)] = true; });
  requestRows_().forEach(function (r) { if (str_(r.Doctor)) real[str_(r.Doctor)] = true; });
  Object.keys(acc).forEach(function (n) { if (n !== acc[n] || real[n]) (linked[acc[n]] = linked[acc[n]] || []).push(n); });
  return read_('Users').rows.filter(function (r) { return str_(r.Name); }).map(function (r) {
    const u = { name: str_(r.Name), role: str_(r.Role), clinic: str_(r.Clinic), email: str_(r.Email), screen: roleScreen_(r.Role), doctorName: str_(r.DoctorName), department: normDept_(r.Department), branch: str_(r.Branch), priceView: parsePriceView_(r.PriceView) };
    if (u.screen === 'doctor') u.linked = linked[u.name] || [];
    if (u.screen === 'nurse') u.doctors = nurseDoctors_(u.name);
    return u;
  });
}

/** أسماء الأطباء (تبويب Doctors + الطلبات) ومن منهم بلا حساب مرتبط — طلباتهم تتخطى مراجعة الطبيب */
function getDoctorLinks_() {
  const acc = doctorAccounts_();
  const names = {};
  read_('Doctors').rows.forEach(function (r) { if (str_(r.DoctorName)) names[str_(r.DoctorName)] = true; });
  const all = Object.keys(names).sort();
  return { names: all, unlinked: all.filter(function (n) { return !acc[n]; }) };
}

function validateUserFields_(u) {
  if (u.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.email)) throw new Error('ERR_BAD_EMAIL');
  if (!roleScreen_(u.role)) throw new Error('ERR_ROLE_UNMAPPED');
}

const PW_MIN = 4, PW_MAX = 64;
const PW_CHANGE_MAX_FAILS = 5;

/**
 * كل مستخدم (طبيب، ممرضة، تموين، إدارة) يغيّر رقمه السري بنفسه:
 * يُتحقق من الرقم الحالي، ثم يُحفظ الجديد مشفّراً (بعد توحيد الأرقام العربية والمسافات كما في الدخول).
 * محاولات خاطئة متكررة للرقم الحالي تقفل التغيير مؤقتاً.
 */
function changePassword_(user, current, next) {
  current = String(current === null || current === undefined ? '' : current);
  next = String(next === null || next === undefined ? '' : next);
  if (!current || !next) throw new Error('ERR_REQUIRED');
  const norm = latinDigits_(next).trim();
  if (norm.length < PW_MIN) throw new Error('ERR_WEAK_PASSWORD');
  if (norm.length > PW_MAX) throw new Error('ERR_PASSWORD_TOO_LONG');
  const cache = CacheService.getScriptCache();
  const failKey = 'cp:' + loginKey_(user.name);
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= PW_CHANGE_MAX_FAILS) throw new Error('ERR_LOGIN_LOCKED');
  withLock_(function () {
    resetMemo_();
    invalidate_('Users');
    const t = freshTable_('Users');
    const row = t.rows.filter(function (r) { return str_(r.Name) === user.name; })[0];
    if (!row) throw new Error('ERR_SESSION');
    const candidates = [current, latinDigits_(current).trim()].filter(function (p, i, a) { return p && a.indexOf(p) === i; });
    if (!candidates.some(function (p) { return verifyPassword_(row.Password, p); })) {
      cache.put(failKey, String(fails + 1), LOGIN_LOCK_SECONDS);
      throw new Error('ERR_WRONG_PASSWORD');
    }
    if (verifyPassword_(row.Password, norm)) throw new Error('ERR_SAME_PASSWORD');
    setCells_(t, row, { Password: hashPassword_(norm), PasswordChangedAt: new Date() });
  });
  cache.remove(failKey);
  logAction_('', 'تغيير الرقم السري', user.name);
  return true;
}

function createUser_(user, u) {
  u = u || {};
  const name = clean_(u.name, 80);
  const password = String(u.password || '');
  if (!name || !password) throw new Error('ERR_REQUIRED');
  if (password.length < 4) throw new Error('ERR_WEAK_PASSWORD');
  const fields = { role: str_(u.role), clinic: clean_(u.clinic, 500), email: str_(u.email), doctorName: clean_(u.doctorName, 120), department: normDept_(u.department), branch: validBranch_(u.branch), priceView: parsePriceView_(u.priceView) };
  validateUserFields_(fields);
  if (getUsers_().some(function (x) { return loginKey_(x.name) === loginKey_(name); })) throw new Error('ERR_USER_EXISTS');
  newDoctorFor_(name, fields, u.newDoctor);
  requireDoctorLink_(name, fields);
  if (roleScreen_(fields.role) === 'nurse') setNurseDoctors_(name, u.doctors);
  append_('Users', { Name: name, Password: hashPassword_(latinDigits_(password).trim()), Role: fields.role, Clinic: fields.clinic, Email: fields.email,
    DoctorName: roleScreen_(fields.role) === 'doctor' ? fields.doctorName : '', Department: fields.department, Branch: fields.branch,
    PriceView: PRICE_GATED_.indexOf(roleScreen_(fields.role)) !== -1 && fields.priceView ? PRICE_VIEW_LABEL_[fields.priceView] : '' });
  logAction_('', 'إنشاء مستخدم: ' + name, user.name);
  return getUsers_();
}

function countAdmins_(except) {
  return getUsers_().filter(function (u) { return u.screen === 'admin' && u.name !== except; }).length;
}

/**
 * نقل الطلبات المعلقة من حساب (ممرضة استقالت) إلى حساب آخر يكمّلها:
 * المعلّق = بانتظار اعتماد الطبيب، مرفوض راجع لها، قيد التجهيز/المندوب، أو أُرسل وبانتظار الاستلام.
 * المستلَم والملغي يبقى باسمها كما هو (سجل).
 */
const TRANSFERABLE_ST_ = [ST.NEW, ST.REVIEW, ST.APPROVED, ST.REJECTED, ST.PREP, ST.VENDOR_WAIT, ST.VENDOR_RECV, ST.SENT];
function getOpenRequestsOf_(user, name) {
  name = str_(name);
  if (!name) throw new Error('ERR_REQUIRED');
  return requestRows_().filter(function (r) { return str_(r.Nurse) === name && TRANSFERABLE_ST_.indexOf(str_(r.Status) || ST.NEW) !== -1; })
    .map(function (r) { const q = mapRequest_(r); return { id: q.id, date: q.date, status: q.status, clinic: q.clinic, branch: q.branch, doctor: q.doctor, type: q.type }; })
    .sort(function (a, b) { return toMs_(b.date) - toMs_(a.date); });
}
function transferRequests_(user, payload) {
  payload = payload || {};
  const from = str_(payload.from), to = str_(payload.to), ids = (Array.isArray(payload.ids) ? payload.ids : []).map(str_).filter(String);
  if (!from || !to || !ids.length) throw new Error('ERR_REQUIRED');
  if (from === to) throw new Error('ERR_SAME_USER');
  const src = read_('Users').rows.filter(function (r) { return str_(r.Name) === from; })[0];
  const dst = read_('Users').rows.filter(function (r) { return str_(r.Name) === to; })[0];
  if (!dst) throw new Error('ERR_NOT_FOUND');
  // نفس نوع الحساب: طلبات الممرضة لممرضة، وطلبات المعمل لمسؤول معمل
  const scr = function (r) { return r ? roleScreen_(r.Role) : ''; };
  if (src && scr(src) !== scr(dst)) throw new Error('ERR_TRANSFER_ROLE');
  // الحساب الأصلي محذوف (ممرضة مشت): يُسند فقط لحساب يرفع ويستلم الطلبات
  if (!src && ['nurse', 'housekeeper', 'lab'].indexOf(scr(dst)) === -1) throw new Error('ERR_TRANSFER_ROLE');
  const moved = withLock_(function () {
    const t = tableWithCols_('Requests'), ups = [], at = new Date();
    t.rows.forEach(function (r) {
      if (ids.indexOf(str_(r.RequestID)) === -1) return;
      if (str_(r.Nurse) !== from || TRANSFERABLE_ST_.indexOf(str_(r.Status) || ST.NEW) === -1) throw new Error('ERR_BAD_TRANSITION:' + str_(r.RequestID));
      // أول صاحب للطلب يبقى محفوظاً لو نُقل أكثر من مرة
      ups.push({ row: r, obj: { Nurse: to, TransferredFrom: str_(r.TransferredFrom) || from, TransferredAt: at, TransferredBy: user.name } });
    });
    if (ups.length !== ids.length) throw new Error('ERR_NOT_FOUND');
    setMany_(t, ups);
    const now = new Date();
    ups.forEach(function (u) {
      const id = str_(u.row.RequestID);
      append_('Comments', { Timestamp: now, RequestID: id, Author: user.name, Role: user.role, Message: '🔁 نُقل الطلب من ' + from + ' إلى ' + to + ' لإكماله' });
      logAction_(id, 'نقل الطلب من ' + from + ' إلى ' + to, user.name);
    });
    return ups.map(function (u) { return str_(u.row.RequestID); });
  });
  try { nk_('transfer'); notifyUser_(to, 'نُقلت لك طلبات لإكمالها (' + moved.length + ')', 'نُقلت إليك من ' + from + ' الطلبات: ' + moved.join('، ') + '\nتابعها من «طلباتي»: الاستلام أو المتابعة حتى تُقفل.'); } catch (e) { /* الإشعار اختياري */ }
  return { moved: moved, left: getOpenRequestsOf_(user, from) };
}

function updateUser_(user, name, u) {
  u = u || {};
  const t = read_('Users');
  const row = t.rows.filter(function (r) { return str_(r.Name) === str_(name); })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  const fields = { role: str_(u.role), clinic: clean_(u.clinic, 500), email: str_(u.email), doctorName: clean_(u.doctorName, 120), department: normDept_(u.department), branch: validBranch_(u.branch), priceView: parsePriceView_(u.priceView) };
  validateUserFields_(fields);
  if (roleScreen_(row.Role) === 'admin' && roleScreen_(fields.role) !== 'admin' && countAdmins_(str_(name)) === 0) {
    throw new Error('ERR_LAST_ADMIN');
  }
  newDoctorFor_(str_(name), fields, u.newDoctor);
  requireDoctorLink_(str_(name), fields);
  const upd = { Role: fields.role, Clinic: fields.clinic, Email: fields.email, DoctorName: roleScreen_(fields.role) === 'doctor' ? fields.doctorName : '', Department: fields.department, Branch: fields.branch,
    PriceView: PRICE_GATED_.indexOf(roleScreen_(fields.role)) !== -1 && fields.priceView ? PRICE_VIEW_LABEL_[fields.priceView] : '' };
  if (u.password) {
    if (String(u.password).length < 4) throw new Error('ERR_WEAK_PASSWORD');
    upd.Password = hashPassword_(latinDigits_(String(u.password)).trim());
    upd.PasswordChangedAt = ''; // An administrator reset needs a personal change again.
  }
  setCells_(t, row, upd);
  if (roleScreen_(fields.role) === 'nurse') setNurseDoctors_(str_(name), u.doctors);
  logAction_('', 'تعديل مستخدم: ' + name, user.name);
  return getUsers_();
}

function deleteUser_(user, name) {
  name = str_(name);
  if (name === user.name) throw new Error('ERR_DELETE_SELF');
  const t = read_('Users');
  const row = t.rows.filter(function (r) { return str_(r.Name) === name; })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  if (roleScreen_(row.Role) === 'admin' && countAdmins_(name) === 0) throw new Error('ERR_LAST_ADMIN');
  deleteRow_(t, row);
  logAction_('', 'حذف مستخدم: ' + name, user.name);
  return getUsers_();
}

function saveRole_(user, name, screen, perms) {
  name = clean_(name, 60);
  screen = str_(screen);
  // صلاحيات الأدوار الإدارية: قائمة مختارة من PERMS (فارغة = لا شيء، غير مرسلة = الافتراضي). الأدمن «*» دائماً
  let permCell = '';
  if (screen === 'admin') permCell = '*';
  else if (Array.isArray(perms)) {
    const allow = MGMT_SCREENS.indexOf(screen) !== -1 ? PERMS : GRANTABLE_ALL_;
    const list = perms.map(str_).filter(function (p, i, a) { return allow.indexOf(p) !== -1 && a.indexOf(p) === i; });
    permCell = list.length ? list.join(',') : (MGMT_SCREENS.indexOf(screen) !== -1 ? 'none' : '');
  }
  if (!name) throw new Error('ERR_REQUIRED');
  if (SCREENS.indexOf(screen) === -1) throw new Error('ERR_BAD_SCREEN');
  const t = read_('Roles');
  const row = t.rows.filter(function (r) { return str_(r.RoleName) === name; })[0];
  if (row) {
    if (roleScreen_(name) === 'admin' && screen !== 'admin') {
      const others = getUsers_().filter(function (u) { return u.screen === 'admin' && u.role !== name; }).length;
      if (!others) throw new Error('ERR_LAST_ADMIN');
    }
    setCells_(t, row, { Screen: screen, Permissions: permCell });
  } else {
    append_('Roles', { RoleName: name, Screen: screen, Permissions: permCell });
  }
  logAction_('', 'حفظ دور: ' + name + ' (' + screen + (permCell ? ': ' + permCell : '') + ')', user.name);
  return getRoles_();
}

function deleteRole_(user, name) {
  name = str_(name);
  if (getUsers_().some(function (u) { return u.role === name; })) throw new Error('ERR_ROLE_IN_USE');
  const t = read_('Roles');
  const row = t.rows.filter(function (r) { return str_(r.RoleName) === name; })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  deleteRow_(t, row);
  return getRoles_();
}


/* =====================================================================
 *  إدارة الكتالوج من الموقع: إضافة وتعديل وحذف الأصناف وتصنيفها
 *  (الاسم البديل AliasOf والأصناف الحرة غير المعتمدة لا تظهر هنا — لها تبويبها)
 * ===================================================================== */

/** الجدول بكل أعمدة SCHEMA (يضيف الناقص في الشيت ويقرأه من جديد بدل نسخة الكاش القديمة) */
function tableWithCols_(name) {
  const t = read_(name);
  if (!(SCHEMA[name] || []).some(function (h) { return !(h in t.col); })) return t;
  ensureHeaders_(sheet_(name), [t.headers.slice()], SCHEMA[name]);
  markDirty_(name);
  return read_(name);
}

/** أماكن اسم الصنف في باقي التبويبات: تُحدَّث عند تغيير الاسم حتى لا تنقطع الطلبات والعهدة */
const ITEM_NAME_REFS_ = [['RequestReturns', 'ItemName'], ['RequestItems', 'ItemName'], ['ShipmentItems', 'ItemName'], ['ItemNotes', 'ItemName'],
  ['ClinicStandards', 'Item'], ['Assets', 'Item'], ['AssetTickets', 'Item'], ['ItemsCatalog', 'AliasOf']];

function getCatalogAdmin_(user) {
  const aliases = {};
  const t = read_('ItemsCatalog');
  t.rows.forEach(function (r) {
    const a = str_(r.AliasOf);
    if (a && str_(r.ItemName) && str_(r.FreeStatus) !== FREE_ST.NO) (aliases[a.toLowerCase()] = aliases[a.toLowerCase()] || []).push(str_(r.ItemName));
  });
  const cats = {};
  const items = t.rows.filter(function (r) {
    if (!str_(r.ItemName) || str_(r.AliasOf)) return false;
    return !(str_(r.Category) === FREE_CATEGORY_ && str_(r.FreeStatus) !== FREE_ST.OK);
  }).map(function (r) {
    const c = str_(r.Category);
    if (c) cats[c] = true;
    return { name: str_(r.ItemName), commercial: str_(r.CommercialName), category: c, price: price_(r.Price), priceIssue: priceProblem_(r.Price),
      dept: normDept_(r.Department), type: str_(r.ItemType) || ITEM_TYPES_[0], asset: isAssetOwnership_(r.Ownership), serialized: isYes_(r.Serialized), exempt: isYes_(r.Exempt), monthLimit: monthLimitOf_(r.MonthlyLimit), minQty: monthLimitOf_(r.MinQty) > 1 ? monthLimitOf_(r.MinQty) : 0,
      aliases: aliases[str_(r.ItemName).toLowerCase()] || [] };
  }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  return { items: items, categories: Object.keys(cats).sort(), types: ITEM_TYPES_, depts: DEPTS };
}

function catalogFields_(it) {
  it = it || {};
  const name = clean_(it.name, 120);
  if (!name) throw new Error('ERR_REQUIRED');
  const p = num_(it.price);
  if (it.price === '' || it.price === null || it.price === undefined || isNaN(p) || p < 0 || p > PRICE_MAX) throw new Error('ERR_BAD_PRICE');
  const type = ITEM_TYPES_.indexOf(str_(it.type)) !== -1 ? str_(it.type) : ITEM_TYPES_[0];
  return { name: name, obj: { ItemName: name, CommercialName: clean_(it.commercial, 120), Category: clean_(it.category, 80), Price: round2_(p),
    Department: normDept_(it.dept), ItemType: type, Ownership: it.asset ? 'عهدة' : '', Serialized: it.asset && it.serialized ? 'نعم' : '', Exempt: it.exempt ? 'نعم' : '', MonthlyLimit: monthLimitOf_(it.monthLimit) || '', MinQty: monthLimitOf_(it.minQty) > 1 ? monthLimitOf_(it.minQty) : '' } };
}
function monthLimitOf_(v) { const n = Math.floor(num_(v)); return n > 0 && n <= 100000 ? n : 0; }
/** المطلوب من كل صنف في الطلبات الشهرية لهذا الطبيب في شهر الطلب (المعتمد إن وُجد، وإلا المطلوب) — الملغي والمرفوض لا يُحسب */
function itemMonthUsed_(doctor, month, exceptId) {
  const ids = {};
  requestRows_().forEach(function (r) {
    if (str_(r.Doctor) === doctor && str_(r.Type) === 'شهري' && !isOff_(str_(r.Status)) && str_(r.RequestID) !== str_(exceptId || '') && monthOf_(r.SubmittedAt || r.Date) === month) ids[str_(r.RequestID)] = true;
  });
  const used = {};
  read_('RequestItems').rows.forEach(function (it) { if (ids[str_(it.RequestID)]) { const n = str_(it.ItemName); used[n] = (used[n] || 0) + targetQty_(it); } });
  return used;
}
/** أقل كمية للطلب: صنف مخصص بحد أدنى (MinQty) لا يُطلب بأقل منه */
function checkItemMinQty_(items) {
  const mins = {};
  getCatalog_(false).forEach(function (c) { if (c.minQty) mins[c.name] = c.minQty; });
  items.forEach(function (it) { if (mins[it.name] && it.qty < mins[it.name]) throw new Error('ERR_ITEM_MIN:item=' + it.name + ';min=' + mins[it.name]); });
}
/** حد الصنف الشهري لكل طبيب (الطلب الشهري فقط): items = [{ name, qty }] */
function checkItemMonthLimits_(doctor, items, exceptId) {
  if (!doctor) return;
  const limits = {};
  getCatalog_(false).forEach(function (c) { if (c.monthLimit) limits[c.name] = c.monthLimit; });
  const limited = items.filter(function (it) { return limits[it.name]; });
  if (!limited.length) return;
  const used = itemMonthUsed_(doctor, monthOf_(new Date()), exceptId);
  limited.forEach(function (it) {
    const lim = limits[it.name], left = Math.max(0, lim - (used[it.name] || 0));
    if (it.qty > left) throw new Error('ERR_ITEM_MONTH_LIMIT:item=' + it.name + ';limit=' + lim + ';left=' + left);
  });
}

/** إضافة صنف (orig فارغ) أو تعديله؛ تغيير الاسم ينتقل للطلبات والشحنات والعهدة والأسماء البديلة */
function saveCatalogItem_(user, orig, it) {
  orig = str_(orig);
  const f = catalogFields_(it);
  let renamed = 0, aliasOut = null;
  withLock_(function () {
    resetMemo_();
    const t = read_('ItemsCatalog');
    const same = function (r, n) { return str_(r.ItemName).toLowerCase() === n.toLowerCase(); };
    const clash = t.rows.filter(function (r) { return same(r, f.name) && (!orig || !same(r, orig)); })[0];
    if (clash) throw new Error('ERR_ITEM_EXISTS');
    if (!orig) {
      append_('ItemsCatalog', f.obj);
      aliasOut = syncAliases_(user, f.name, it && it.aliases);
      logAction_('', 'إضافة صنف للكتالوج: ' + f.name + ' (' + f.obj.Price + ')', user.name);
      return;
    }
    const t2 = tableWithCols_('ItemsCatalog');
    const row = t2.rows.filter(function (r) { return same(r, orig) && !str_(r.AliasOf); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const old = str_(row.ItemName);
    setMany_(t2, [{ row: row, obj: f.obj }]);
    // السعر بتنسيق رقمي حتى لا يتحول لتاريخ في الشيت
    sheet_('ItemsCatalog').getRange(row._row, t2.col.Price + 1).setNumberFormat('#,##0.00');
    if (old !== f.name) {
      ITEM_NAME_REFS_.forEach(function (ref) {
        if (!ss_().getSheetByName(ref[0])) return;
        const rt = ref[0] === 'ItemsCatalog' ? read_('ItemsCatalog') : read_(ref[0]);
        if (rt.col[ref[1]] === undefined) return;
        const ups = rt.rows.filter(function (r) { return str_(r[ref[1]]) === old; }).map(function (r) { const o = {}; o[ref[1]] = f.name; return { row: r, obj: o }; });
        if (ups.length) { setMany_(rt, ups); if (ref[0] !== 'ItemsCatalog') renamed += ups.length; }
      });
    }
    aliasOut = syncAliases_(user, f.name, it && it.aliases);
    logAction_('', 'تعديل صنف: ' + old + (old !== f.name ? ' ← ' + f.name : '') + ' · ' + [f.obj.Category, f.obj.Department, f.obj.ItemType, f.obj.Price].filter(String).join(' · '), user.name);
    resetMemo_();
  });
  return { ok: true, name: f.name, renamed: renamed, aliases: aliasOut };
}

/**
 * تصنيف أصناف محددة دفعة واحدة: c = { dept: 'أسنان'|'جلدية'|'' (مشترك)، type: مستهلك|ماتيريال|أدوات، asset: true|false }
 * — كل حقل غير مُرسل (undefined) يبقى كما هو. الأسماء البديلة لا تُمس.
 */
function classifyCatalogItems_(user, names, c) {
  c = c || {};
  if (!Array.isArray(names) || !names.length) throw new Error('ERR_REQUIRED');
  const want = {};
  names.slice(0, 2000).forEach(function (n) { want[str_(n).toLowerCase()] = true; });
  const obj = {};
  if (c.dept !== undefined) { if (c.dept !== '' && DEPTS.indexOf(str_(c.dept)) === -1) throw new Error('ERR_BAD_DEPT'); obj.Department = normDept_(c.dept); }
  if (c.type !== undefined) { if (ITEM_TYPES_.indexOf(str_(c.type)) === -1) throw new Error('ERR_FREE_ITEM_TYPE'); obj.ItemType = str_(c.type); }
  if (c.asset !== undefined) { obj.Ownership = c.asset ? 'عهدة' : ''; if (!c.asset) obj.Serialized = ''; }
  if (!Object.keys(obj).length) throw new Error('ERR_REQUIRED');
  let n = 0;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('ItemsCatalog');
    const ups = t.rows.filter(function (r) { return want[str_(r.ItemName).toLowerCase()] && !str_(r.AliasOf); }).map(function (r) { return { row: r, obj: obj }; });
    if (ups.length) setMany_(t, ups);
    n = ups.length;
    logAction_('', 'تصنيف ' + n + ' صنف: ' + [obj.Department !== undefined ? 'القسم ' + (obj.Department || 'مشترك') : '', obj.ItemType || '', obj.Ownership !== undefined ? (obj.Ownership ? 'عهدة' : 'ليست عهدة') : ''].filter(String).join(' · '), user.name);
  });
  resetMemo_();
  return { updated: n, catalog: getCatalogAdmin_(user) };
}

/**
 * إضافة أصناف دفعة واحدة (لصق من Excel): نفس خانات الصنف الفردي.
 * يُفحص كل سطر أولاً — إن كان في أي سطر خطأ لا يُحفظ شيء ويرجع { errors: [{ row, code, col }] } لتصحيحه في الجدول.
 * القسم: أسنان/جلدية/فارغ = مشترك · النوع: مستهلك/ماتيريال/أدوات (فارغ = مستهلك) · عهدة/رقم تسلسلي: نعم/لا
 */
const BULK_MAX_ = 500;
function yesNo_(v) {
  v = str_(v).toLowerCase();
  if (!v || /^(لا|no|n|0|false|-)$/.test(v)) return false;
  if (/^(نعم|yes|y|1|true|✓|✔|x)$/.test(v)) return true;
  return null;
}
function bulkType_(v) {
  v = str_(v).toLowerCase();
  if (!v || /مستهلك|consum/.test(v)) return ITEM_TYPES_[0];
  if (/ماتيريال|مادة|material/.test(v)) return ITEM_TYPES_[1];
  if (/أدوات|ادوات|اداة|أداة|tool|instrument/.test(v)) return ITEM_TYPES_[2];
  if (/جهاز|اجهزة|أجهزة|device|equipment|machine/.test(v)) return ITEM_TYPES_[3];
  return null;
}
function saveCatalogItems_(user, items) {
  if (!Array.isArray(items) || !items.length) throw new Error('ERR_NO_ITEMS');
  if (items.length > BULK_MAX_) throw new Error('ERR_TOO_MANY_ITEMS');
  const errors = [], ready = [];
  const cat = read_('ItemsCatalog').rows;
  const taken = {};
  cat.forEach(function (r) { const k = str_(r.ItemName).toLowerCase(); if (k) taken[k] = r; });
  const inBatch = {};
  items.forEach(function (raw, i) {
    raw = raw || {};
    const err = function (code, col) { errors.push({ row: i, code: code, col: col }); };
    const dept = str_(raw.dept), deptN = dept ? normDept_(dept) : '';
    if (dept && !deptN && !/مشترك|shared|both|الكل/i.test(dept)) return err('ERR_BAD_DEPT', 'dept');
    const type = bulkType_(raw.type);
    if (!type) return err('ERR_BAD_TYPE', 'type');
    const asset = yesNo_(raw.asset), serial = yesNo_(raw.serialized);
    if (asset === null) return err('ERR_BAD_YESNO', 'asset');
    if (serial === null) return err('ERR_BAD_YESNO', 'serialized');
    let f;
    try {
      f = catalogFields_({ name: raw.name, commercial: raw.commercial, category: raw.category, price: str_(raw.price).replace(/[,٬\s]/g, '').replace(/[٠-٩]/g, function (d) { return String(d.charCodeAt(0) - 1632); }),
        dept: deptN, type: type, asset: asset, serialized: asset && serial });
    } catch (e) { return err(String(e.message), e.message === 'ERR_REQUIRED' ? 'name' : 'price'); }
    const k = f.name.toLowerCase();
    if (taken[k]) return err('ERR_ITEM_EXISTS', 'name');
    if (inBatch[k] !== undefined) return err('ERR_ITEM_DUP', 'name');
    inBatch[k] = i;
    const aliases = str_(raw.aliases).split(/[،,;|\n]+/).map(function (a) { return clean_(a, 120); }).filter(String);
    for (let j = 0; j < aliases.length; j++) {
      const ak = aliases[j].toLowerCase(), hit = taken[ak];
      if (hit && !(str_(hit.Category) === FREE_CATEGORY_ && !str_(hit.AliasOf) && str_(hit.FreeStatus) === FREE_ST.NO)) return err('ERR_ALIAS_TAKEN:' + aliases[j], 'aliases');
    }
    if (aliases.length > ALIAS_MAX_) return err('ERR_TOO_MANY_ALIASES', 'aliases');
    ready.push({ f: f, aliases: aliases, row: i });
  });
  // اسم بديل يساوي اسم صنف في نفس الدفعة
  ready.forEach(function (x) { x.aliases.forEach(function (a) { if (inBatch[a.toLowerCase()] !== undefined) errors.push({ row: x.row, code: 'ERR_ALIAS_TAKEN:' + a, col: 'aliases' }); }); });
  if (errors.length) return { ok: false, errors: errors, saved: 0 };
  withLock_(function () {
    resetMemo_();
    // نفس الفحص داخل القفل (لو أضاف أحد صنفاً بنفس الاسم أثناء التعبئة)
    const fresh = {};
    freshTable_('ItemsCatalog').rows.forEach(function (r) { fresh[str_(r.ItemName).toLowerCase()] = true; });
    const clash = ready.filter(function (x) { return fresh[x.f.name.toLowerCase()]; })[0];
    if (clash) throw new Error('ERR_ITEM_EXISTS');
    ready.forEach(function (x) { append_('ItemsCatalog', x.f.obj); });
    ready.forEach(function (x) { if (x.aliases.length) syncAliases_(user, x.f.name, x.aliases); });
    logAction_('', 'إضافة ' + ready.length + ' صنف للكتالوج دفعة واحدة: ' + ready.slice(0, 20).map(function (x) { return x.f.name; }).join('، ') + (ready.length > 20 ? '…' : ''), user.name);
    // السعر بتنسيق رقمي حتى لا يتحول لتاريخ في الشيت
    try {
      const t2 = tableWithCols_('ItemsCatalog'), sh = sheet_('ItemsCatalog');
      t2.rows.filter(function (r) { return inBatch[str_(r.ItemName).toLowerCase()] !== undefined; }).forEach(function (r) { sh.getRange(r._row, t2.col.Price + 1).setNumberFormat('#,##0.00'); });
    } catch (e) { /* التنسيق تحسين فقط */ }
  });
  return { ok: true, saved: ready.length, errors: [] };
}

const ALIAS_MAX_ = 30;
/**
 * الأسماء البديلة لصنف (كل ممرضة تسميه باسم، والطلب يُسجَّل باسم التموين).
 * aliases غير مرسلة = بلا تغيير. اسم صنف رسمي أو اسم بديل لصنف آخر لا يُقبل، والصنف الحر الذي ينتظر المراجعة يُربط من تبويبه.
 * الاسم الحر المرفوض سابقاً يصير اسماً بديلاً لهذا الصنف.
 */
function syncAliases_(user, target, aliases) {
  if (!Array.isArray(aliases)) return null;
  const tk = target.toLowerCase(), want = [], seen = {};
  aliases.forEach(function (a) {
    a = clean_(a, 120);
    const k = a.toLowerCase();
    if (!a || k === tk || seen[k]) return;
    seen[k] = true; want.push(a);
  });
  if (want.length > ALIAS_MAX_) throw new Error('ERR_TOO_MANY_ALIASES');
  const t = freshTable_('ItemsCatalog');
  const byName = {};
  t.rows.forEach(function (r) { if (str_(r.ItemName)) (byName[str_(r.ItemName).toLowerCase()] = byName[str_(r.ItemName).toLowerCase()] || []).push(r); });
  const mine = t.rows.filter(function (r) { return str_(r.AliasOf).toLowerCase() === tk; });
  const convert = [];
  want.forEach(function (a) {
    const hits = (byName[a.toLowerCase()] || []).filter(function (r) { return str_(r.AliasOf).toLowerCase() !== tk; });
    hits.forEach(function (r) {
      const isFree = str_(r.Category) === FREE_CATEGORY_ && !str_(r.AliasOf);
      if (isFree && str_(r.FreeStatus) === FREE_ST.NO) { convert.push(r); return; }
      if (isFree) throw new Error('ERR_ALIAS_IS_FREE:' + a);
      throw new Error('ERR_ALIAS_TAKEN:' + a);
    });
  });
  if (convert.length) setMany_(t, convert.map(function (r) { return { row: r, obj: { AliasOf: target, Category: '', FreeStatus: FREE_ST.OK, FreeNote: 'اسم بديل لـ ' + target + ' — ' + user.name } }; }));
  // المحذوف من القائمة: من الأسفل للأعلى حتى لا تتغير أرقام الصفوف أثناء الحذف
  const removed = mine.filter(function (r) { return !seen[str_(r.ItemName).toLowerCase()]; });
  removed.sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { sheet_('ItemsCatalog').deleteRow(r._row); });
  if (removed.length) markDirty_('ItemsCatalog');
  const have = {};
  mine.concat(convert).forEach(function (r) { have[str_(r.ItemName).toLowerCase()] = true; });
  const added = want.filter(function (a) { return !have[a.toLowerCase()]; });
  added.forEach(function (a) {
    append_('ItemsCatalog', { ItemName: a, AliasOf: target, FreeStatus: FREE_ST.OK, FreeBy: user.name, FreeAt: new Date(), FreeNote: 'اسم بديل أضافه ' + user.name });
  });
  if (added.length || removed.length || convert.length) {
    logAction_('', 'أسماء بديلة لـ ' + target + ': ' + (added.concat(convert.map(function (r) { return str_(r.ItemName); })).length ? '+' + added.concat(convert.map(function (r) { return str_(r.ItemName); })).join('، ') : '') +
      (removed.length ? ' −' + removed.map(function (r) { return str_(r.ItemName); }).join('، ') : ''), user.name);
  }
  return { added: added.length + convert.length, removed: removed.length };
}

/** حذف صنف: يُمنع إن كان في طلب مفتوح لم يُرسل أو عهدة قائمة؛ أسماؤه البديلة تُحذف معه */
/** حذف عدة أصناف دفعة واحدة: كل صنف يُفحص وحده (صنف مستخدم في طلب مفتوح أو عهدة يبقى ويُذكر سببه) */
function deleteCatalogItems_(user, names) {
  names = (Array.isArray(names) ? names : []).map(str_).filter(String).slice(0, 500);
  if (!names.length) throw new Error('ERR_REQUIRED');
  const deleted = [], failed = [];
  names.forEach(function (n) {
    try { deleteCatalogItem_(user, n); deleted.push(n); } catch (e) { failed.push({ name: n, error: String((e && e.message) || e) }); }
  });
  return { deleted: deleted, failed: failed };
}

function deleteCatalogItem_(user, name) {
  name = str_(name);
  if (!name) throw new Error('ERR_REQUIRED');
  withLock_(function () {
    resetMemo_();
    const t = freshTable_('ItemsCatalog');
    const key = name.toLowerCase();
    const row = t.rows.filter(function (r) { return str_(r.ItemName).toLowerCase() === key && !str_(r.AliasOf); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const closed = {};
    requestRows_().forEach(function (r) { const st = str_(r.Status); if (st === ST.RECEIVED || isOff_(st)) closed[str_(r.RequestID)] = true; });
    const open = {};
    read_('RequestItems').rows.forEach(function (r) {
      if (str_(r.ItemName).toLowerCase() === key && !r.DispatchedAt && !closed[str_(r.RequestID)]) open[str_(r.RequestID)] = true;
    });
    const n = Object.keys(open).length;
    if (n) throw new Error('ERR_ITEM_IN_USE:' + n);
    if (ss_().getSheetByName('Assets') && read_('Assets').rows.some(function (r) { return str_(r.Item).toLowerCase() === key && !/مسترجع|returned|مفقود|تالف/i.test(str_(r.Status)); })) throw new Error('ERR_ITEM_IN_CUSTODY');
    // من الأسفل للأعلى حتى لا تتغير أرقام الصفوف أثناء الحذف
    t.rows.filter(function (r) { return r === row || str_(r.AliasOf).toLowerCase() === key; })
      .sort(function (a, b) { return b._row - a._row; })
      .forEach(function (r) { sheet_('ItemsCatalog').deleteRow(r._row); });
    markDirty_('ItemsCatalog');
    logAction_('', 'حذف صنف من الكتالوج: ' + str_(row.ItemName), user.name);
    resetMemo_();
  });
  return { ok: true };
}

/* =====================================================================
 *  إدارة الأطباء من الموقع: إضافة وتعديل وحذف، التخصص والعيادات، وربط حساب الدخول
 * ===================================================================== */

/** اسم الحساب المرتبط بكل طبيب (الربط الصريح DoctorName أو التطابق بالاسم) */
function doctorLogin_(doc) {
  const acc = doctorAccounts_();
  return acc[doc] || '';
}

function getDoctorsAdmin_(user) {
  const specs = {}, subs = {};
  const docs = read_('Doctors').rows.filter(function (r) { return str_(r.DoctorName); }).map(function (r) {
    const d = { name: str_(r.DoctorName), specialty: str_(r.Specialty || r.Type || r['التخصص']), subspecialty: str_(r.Subspecialty),
      clinics: str_(r.Clinic).split(/[,،]/).map(str_).filter(String), nurse: str_(r.NurseName), nurses: nurseList_(r.NurseName),
      branches: str_(r.Branches).split(/[,،]/).map(str_).filter(String), login: doctorLogin_(str_(r.DoctorName)) || str_(r.LoginName),
      billing: /عياد|clinic/i.test(str_(r.Billing || r['طريقة الحسبة'])) ? 'clinic' : 'box' };
    if (d.specialty) specs[d.specialty] = true;
    if (d.subspecialty) subs[d.subspecialty] = true;
    return d;
  }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  const users = {};
  read_('Users').rows.forEach(function (u) { if (str_(u.Name)) users[loginKey_(u.Name)] = roleScreen_(u.Role); });
  docs.forEach(function (d) { d.hasAccount = !!d.login && users[loginKey_(d.login)] === 'doctor'; });
  ['Dentistry', 'Derma'].forEach(function (x) { specs[x] = true; });
  return { doctors: docs, specialties: Object.keys(specs).sort(), subspecialties: Object.keys(subs).sort(),
    clinics: getClinics_().map(function (c) { return { name: c.name, branch: c.branch, type: c.type }; }), branches: getBranches_(),
    nurses: read_('Users').rows.filter(function (u) { return str_(u.Name) && roleScreen_(u.Role) === 'nurse'; }).map(function (u) { return str_(u.Name); }).sort() };
}

/** دور الطبيب الافتراضي للحسابات الجديدة (أول دور شاشته doctor) */
function doctorRole_() {
  const r = getRoles_().filter(function (x) { return x.screen === 'doctor'; })[0];
  if (!r) throw new Error('ERR_ROLE_UNMAPPED');
  return r.name;
}

/**
 * حفظ طبيب (orig فارغ = جديد). d = { name, specialty, subspecialty, clinics[], nurse, login, password }
 * login: اسم الدخول — إن لم يوجد يُنشأ حساب طبيب بالرقم السري، وإن وُجد (حساب طبيب) يُربط به ويُغيَّر رقمه إن كُتب.
 * تغيير اسم الطبيب ينتقل لطلباته وبوكسه وإرساليات المعمل وربط حسابه.
 */
function saveDoctor_(user, orig, d) {
  orig = str_(orig);
  d = d || {};
  const name = clean_(d.name, 120);
  if (!name) throw new Error('ERR_REQUIRED');
  const login = clean_(d.login, 80), password = latinDigits_(String(d.password || '')).trim();
  if (password && password.length < PW_MIN) throw new Error('ERR_WEAK_PASSWORD');
  const clinics = (Array.isArray(d.clinics) ? d.clinics : str_(d.clinics).split(/[,،]/)).map(function (c) { return clean_(c, 120); }).filter(String);
  const out = { ok: true, created: false, renamed: 0 };
  withLock_(function () {
    resetMemo_();
    const t = read_('Doctors');
    const clash = t.rows.filter(function (r) { return doctorKey_(str_(r.DoctorName)) === doctorKey_(name) && (!orig || str_(r.DoctorName) !== orig); })[0];
    if (clash) throw new Error('ERR_DOCTOR_EXISTS');
    // الحساب: نتحقق قبل أي كتابة
    const ut = read_('Users');
    const acct = login ? ut.rows.filter(function (u) { return loginKey_(u.Name) === loginKey_(login); })[0] : null;
    if (acct && roleScreen_(acct.Role) !== 'doctor') throw new Error('ERR_USER_EXISTS');
    if (login && !acct && !password) throw new Error('ERR_PASSWORD_REQUIRED');
    const nurses = Array.isArray(d.nurses) ? d.nurses.map(function (x) { return clean_(x, 80); }).filter(String) : nurseList_(clean_(d.nurse, 300));
    const obj = { DoctorName: name, Specialty: clean_(d.specialty, 60), Subspecialty: clean_(d.subspecialty, 80), Clinic: clinics.join(', '),
      NurseName: nurses.join(', '), LoginName: login };
    // الفروع التي يعمل بها (فارغ = فروع عياداته)
    if (Array.isArray(d.branches)) {
      const all = getBranches_();
      const br = d.branches.map(str_).filter(function (b, i, a) { return b && a.indexOf(b) === i; });
      if (br.some(function (b) { return all.indexOf(b) === -1; })) throw new Error('ERR_BAD_BRANCH');
      obj.Branches = br.join(', ');
    }
    tableWithCols_('Doctors');
    // طريقة الحسبة: «عيادة» = كل مستهلكات عيادته الأولى عليه · «بوكس» = ما يُطلب باسمه فقط
    if (d.billing === 'clinic' || d.billing === 'box') obj.Billing = d.billing === 'clinic' ? 'عيادة' : 'بوكس';
    if (!orig) append_('Doctors', obj);
    else {
      const row = t.rows.filter(function (r) { return str_(r.DoctorName) === orig; })[0];
      if (!row) throw new Error('ERR_NOT_FOUND');
      const t2 = tableWithCols_('Doctors');
      const row2 = t2.rows.filter(function (r) { return str_(r.DoctorName) === orig; })[0];
      setMany_(t2, [{ row: row2, obj: obj }]);
      if (orig !== name) {
        [['Requests', 'Doctor'], ['Boxes', 'Owner'], ['LabCases', 'Doctor'], ['Users', 'DoctorName']].forEach(function (ref) {
          if (!ss_().getSheetByName(ref[0])) return;
          const rt = read_(ref[0]);
          if (rt.col[ref[1]] === undefined) return;
          const ups = rt.rows.filter(function (r) { return str_(r[ref[1]]) === orig; }).map(function (r) { const o = {}; o[ref[1]] = name; return { row: r, obj: o }; });
          if (ups.length) { setMany_(rt, ups); if (ref[0] === 'Requests') out.renamed = ups.length; }
        });
      }
    }
    if (login) {
      const ut2 = read_('Users');
      const a2 = ut2.rows.filter(function (u) { return loginKey_(u.Name) === loginKey_(login); })[0];
      if (a2) {
        const upd = { DoctorName: name };
        if (password) { upd.Password = hashPassword_(password); upd.PasswordChangedAt = ''; }
        setMany_(ut2, [{ row: a2, obj: upd }]);
      } else {
        append_('Users', { Name: login, Password: hashPassword_(password), Role: doctorRole_(), DoctorName: name, Department: normDept_(obj.Specialty) });
        out.created = true;
      }
    }
    logAction_('', (orig ? 'تعديل طبيب: ' + orig + (orig !== name ? ' ← ' + name : '') : 'إضافة طبيب: ' + name) +
      (login ? ' · الحساب: ' + login + (out.created ? ' (جديد)' : '') + (password ? ' · رقم سري جديد' : '') : ''), user.name);
    resetMemo_();
  });
  return out;
}

/** حذف طبيب: يُمنع إن كان له طلب مفتوح؛ ويُحذف حسابه أيضاً إن طُلب ذلك */
function deleteDoctor_(user, name, opts) {
  name = str_(name);
  if (!name) throw new Error('ERR_REQUIRED');
  let accountDeleted = false;
  withLock_(function () {
    resetMemo_();
    const t = read_('Doctors');
    const row = t.rows.filter(function (r) { return str_(r.DoctorName) === name; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const open = requestRows_().filter(function (r) { const st = str_(r.Status); return str_(r.Doctor) === name && st !== ST.RECEIVED && !isOff_(st); }).length;
    if (open) throw new Error('ERR_DOCTOR_IN_USE:' + open);
    const login = doctorLogin_(name);
    deleteRow_(t, row);
    if (opts && opts.deleteAccount && login) {
      const ut = read_('Users');
      const a = ut.rows.filter(function (u) { return str_(u.Name) === login && roleScreen_(u.Role) === 'doctor'; })[0];
      if (a) { deleteRow_(ut, a); accountDeleted = true; }
    }
    logAction_('', 'حذف طبيب: ' + name + (accountDeleted ? ' (وحسابه ' + login + ')' : ''), user.name);
    resetMemo_();
  });
  return { ok: true, accountDeleted: accountDeleted };
}

/* =====================================================================
 *  المعمل: إرساليات المرضى من العيادة للمعمل (داخلي أو خارجي)
 *  كل إرسالية = مريض + رقم ملف + طبيب، وفيها سطر أو أكثر (عمل لمعمل معيّن).
 *  مسار السطر: أُرسل من العيادة ← استلمه المعمل ← قيد العمل (داخلي) أو عند معمل خارجي ← جاهز ← أُرسل للعيادة ← استلمته العيادة
 * ===================================================================== */

const LAB_ST = {
  NEW: 'أُرسل من العيادة', RECEIVED: 'استلمه المعمل', WORK: 'قيد العمل', EXTERNAL: 'عند معمل خارجي',
  READY: 'جاهز', SENT: 'أُرسل للعيادة', DELIVERED: 'استلمته العيادة', PATIENT: 'سُلِّم للمريض'
};
const LAB_ORDER = [LAB_ST.NEW, LAB_ST.RECEIVED, LAB_ST.WORK, LAB_ST.EXTERNAL, LAB_ST.READY, LAB_ST.SENT, LAB_ST.DELIVERED, LAB_ST.PATIENT];
const LAB_DONE = [LAB_ST.READY, LAB_ST.SENT, LAB_ST.DELIVERED, LAB_ST.PATIENT];
const LAB_CLOSED = [LAB_ST.DELIVERED, LAB_ST.PATIENT]; // وصلت العيادة (أو المريض) — تُؤرشف بعد 60 يوماً
const LAB_REDO_REASONS = ['مقاس', 'لون', 'كسر', 'خطأ تصميم', 'تأخير', 'أخرى'];
const LAB_WORK_TYPES_DEFAULT = ['Crown', 'Veneer', 'Bridge', 'Inlay', 'Onlay', 'Denture', 'Night Guard', 'Implant Crown', 'Temporary', 'Surgical Guide'];
const LAB_WORK_TYPES_OLD_ = ['تاج', 'جسر', 'طقم كامل', 'طقم جزئي', 'حافظ مسافة', 'واقي ليلي', 'تقويم متحرك', 'قشور (فينير)', 'حشوة خزفية (إنلاي/أونلاي)', 'زراعة — تاج على زرعة', 'أخرى'];
const LAB_MATERIALS_DEFAULT = ['Zirconia', 'Emax', 'PFM', 'PMMA', 'Composite', 'Acrylic', 'Metal', 'Other'];
const LAB_TURNAROUND_DEFAULT = 10;
const LAB_MAX_ITEMS = 20, LAB_MAX_PHOTOS = 3, LAB_LINE_PHOTOS = 3;

function isYes_(v) { return v === true || /^(نعم|yes|true|1|y|✓)$/i.test(str_(v)); }

function getLabs_() {
  return read_('Labs').rows.filter(function (r) { return str_(r.LabName) && (str_(r.Active) === '' || isYes_(r.Active)); })
    .map(function (r) {
      const days = Math.floor(num_(r.TurnaroundDays));
      return { name: str_(r.LabName), type: /خارج|external/i.test(str_(r.Type)) ? 'خارجي' : 'داخلي', email: str_(r.Email), phone: str_(r.Phone),
        turnaround: days >= 1 && days <= 120 ? days : null };
    });
}
function getLabWorkTypes_() {
  const list = read_('LabWorkTypes').rows.map(function (r) { return str_(r.WorkType); }).filter(String);
  // القائمة العربية القديمة التلقائية (لم يعدّلها أحد) تُستبدل بقائمة العيادة
  if (!list.length || list.join('|') === LAB_WORK_TYPES_OLD_.join('|')) return LAB_WORK_TYPES_DEFAULT.slice();
  return list;
}
function getLabMaterials_() {
  const list = read_('LabMaterials').rows.map(function (r) { return str_(r.Material); }).filter(String);
  return list.length ? list : LAB_MATERIALS_DEFAULT.slice();
}
/** قيمة من تبويب Settings (Key / Value) */
function getSetting_(key, def) {
  const r = read_('Settings').rows.filter(function (x) { return str_(x.Key) === key; })[0];
  return r && str_(r.Value) !== '' ? r.Value : def;
}
function labTurnaroundDefault_() {
  const d = Math.floor(num_(getSetting_('LabTurnaroundDays', LAB_TURNAROUND_DEFAULT)));
  return d >= 1 && d <= 120 ? d : LAB_TURNAROUND_DEFAULT;
}
/** موعد المعمل = تاريخ السكان + أيام التنفيذ (الأطول بين معامل الأعمال، أو الافتراضي من Settings) — نهاية اليوم */
function labDueFrom_(scanDate, labNames, labs) {
  const def = labTurnaroundDefault_();
  let days = 0;
  (labNames || []).forEach(function (n) { const l = labs[n]; days = Math.max(days, (l && l.turnaround) || def); });
  if (!days) days = def;
  const d = new Date(scanDate.getTime() + days * 864e5);
  return parseDay_(Utilities.formatDate(d, TZ, 'yyyy-MM-dd'), true);
}
function getLabConfig_() {
  const labs = getLabs_(), byName = {};
  labs.forEach(function (l) { byName[l.name] = l; });
  return { labs: labs, workTypes: getLabWorkTypes_(), materials: getLabMaterials_(), redoReasons: LAB_REDO_REASONS,
    statuses: LAB_ORDER, turnaround: labTurnaroundDefault_(), iteroLab: iteroLab_(byName) };
}


/** صورة مرفقة (PNG/JPEG) تُحفظ في Drive */
function saveLabPhoto_(fileName, dataUrl) {
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m || m[2].length > 4 * 1024 * 1024) throw new Error('ERR_BAD_IMAGE');
  const type = 'image/' + m[1];
  const blob = Utilities.newBlob(Utilities.base64Decode(m[2]), type, fileName + (m[1] === 'png' ? '.png' : '.jpg'));
  const file = signaturesFolder_().createFile(blob);
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { /* سياسة النطاق */ }
  return file.getUrl();
}

/**
 * رفع حالة للمعمل (New Case) أو إعادة عمل (Remake).
 * payload = { doctor, fileNo, patient?, branch?, scanDate:'YYYY-MM-DD', urgent, notes, delivered (حالة قديمة مسلّمة),
 *             lines:[{lab, workType, material, details}],
 *             redoOf, redoItems:[ItemID], redoReason, redoNote, redoScanDate, redoLab, photos:[dataUrl], clientKey }
 * موعد المعمل يُحسب تلقائياً: تاريخ السكان + أيام التنفيذ (Settings / Labs.TurnaroundDays).
 */
/** معمل سكانات iTero: من Settings (IteroLab) إن كان معملاً نشطاً، وإلا أول معمل داخلي، وإلا أول معمل */
function iteroLab_(labs) {
  const set = str_(getSetting_('IteroLab', ''));
  if (set && labs[set]) return set;
  const names = Object.keys(labs);
  return names.filter(function (n) { return /داخل|internal/i.test(str_(labs[n].type)); })[0] || names[0] || '';
}
function createLabCase_(user, payload) {
  payload = payload || {};
  const doctor = str_(payload.doctor);
  const patient = clean_(payload.patient, 120);
  const fileNo = clean_(payload.fileNo, 40);
  const labs = {};
  getLabs_().forEach(function (l) { labs[l.name] = l; });
  const types = getLabWorkTypes_(), materials = getLabMaterials_();
  const today = parseDay_(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), true);

  // إعادة: أي حالة موجودة (يُوصَل لها برقم الملف)، والأعمال المختارة منها، وسبب وتاريخ سكان جديد
  const redoOf = str_(payload.redoOf);
  let origin = null, redoLines = [];
  if (redoOf) {
    origin = labCaseRow_(redoOf);
    if (!origin) throw new Error('ERR_NOT_FOUND');
    if (LAB_REDO_REASONS.indexOf(str_(payload.redoReason)) === -1) throw new Error('ERR_REDO_REASON');
    const want = (payload.redoItems || []).map(str_);
    redoLines = labItemsOf_(redoOf).filter(function (it) { return want.indexOf(str_(it.ItemID)) !== -1; });
    if (!redoLines.length) throw new Error('ERR_NO_ITEMS');
    if (str_(payload.redoLab) && !labs[str_(payload.redoLab)]) throw new Error('ERR_BAD_LAB');
  }
  const doctorName = redoOf ? str_(origin.Doctor) : doctor;
  const fileNum = redoOf ? str_(origin.FileNo) : fileNo;
  if (!doctorName || !fileNum) throw new Error('ERR_REQUIRED');
  if (!redoOf && !getDoctors_(user, '').some(function (d) { return d.name === doctor; })) throw new Error('ERR_BAD_DOCTOR');
  const scan = parseDay_(redoOf ? payload.redoScanDate : payload.scanDate);
  if (!scan) throw new Error('ERR_SCAN_DATE');
  if (scan.getTime() > today.getTime()) throw new Error('ERR_SCAN_FUTURE');

  // iTero: سكان رقمي — رقم الحالة في الآيتيرو بدل الأعمال؛ يذهب لمعمل الآيتيرو (Settings ← IteroLab، وإلا المعمل الداخلي)
  const isItero = !redoOf && payload.itero !== undefined && payload.itero !== null;
  const iteroNo = isItero ? clean_(payload.itero, 40) : '';
  if (isItero && !iteroNo) throw new Error('ERR_ITERO_NO');
  if (isItero && str_(payload.lab) && !labs[str_(payload.lab)]) throw new Error('ERR_BAD_LAB');
  const lines = isItero ? [{ lab: str_(payload.lab) || iteroLab_(labs), workType: 'iTero', details: 'iTero #' + iteroNo }] : redoOf
    ? redoLines.map(function (it) {
        return { lab: str_(payload.redoLab) || str_(it.Lab), workType: str_(it.WorkType), material: str_(it.Material), details: str_(it.Details), redoOfItem: str_(it.ItemID) };
      })
    : (payload.lines || []).map(function (l) {
        return { lab: str_(l && l.lab), workType: str_(l && l.workType), material: str_(l && l.material), details: clean_(l && l.details, 500),
          photos: ((l && l.photos) || []).slice(0, LAB_LINE_PHOTOS) };
      }).filter(function (l) { return l.lab || l.workType || l.details; });
  if (!lines.length) throw new Error('ERR_NO_ITEMS');
  if (lines.length > LAB_MAX_ITEMS) throw new Error('ERR_TOO_MANY_ITEMS');
  lines.forEach(function (l) {
    if (!labs[l.lab] && !(redoOf && !str_(payload.redoLab))) throw new Error('ERR_BAD_LAB');
    if (!l.workType || (types.indexOf(l.workType) === -1 && !redoOf && !isItero)) throw new Error('ERR_BAD_WORKTYPE');
    if (!redoOf && l.material && materials.indexOf(l.material) === -1) throw new Error('ERR_BAD_MATERIAL'); // المادة اختيارية
  });
  const needed = labDueFrom_(scan, lines.map(function (l) { return l.lab; }), labs);
  const delivered = !redoOf && !!payload.delivered; // إدخال حالة قديمة سُلّمت للمريض
  const photos = (payload.photos || []).slice(0, LAB_MAX_PHOTOS);
  const clientKey = /^[A-Za-z0-9-]{8,64}$/.test(str_(payload.clientKey)) ? str_(payload.clientKey) : '';
  const clinic = redoOf ? str_(origin.Clinic) : doctorClinic_(user, doctor);
  const branches = getBranches_();
  let branch = redoOf ? str_(origin.Branch) : str_(payload.branch);
  if (branch && branches.length && branches.indexOf(branch) === -1) throw new Error('ERR_BAD_BRANCH');
  if (!branch) branch = clinic ? clinicBranch_(clinic) : '';
  const pName = redoOf ? str_(origin.Patient) : patient;

  // مثل الطلبات: حجز رقم بقفل قصير، ثم إلحاق ذري ورفع الصور خارج أي قفل
  if (clientKey) {
    const same = read_('LabCases').rows.filter(function (r) { return str_(r.ClientKey) === clientKey && str_(r.Nurse) === user.name; })[0];
    if (same) return { duplicate: true, id: str_(same.CaseID) };
  }
  const cache = CacheService.getScriptCache();
  const ckKey = clientKey ? 'lck:' + user.name + ':' + clientKey : '';
  // الإعادة رقم فرعي تابع للإرسالية الأساسية: LAB-yyMMdd-001-R1، R2…
  const root = redoOf ? labRootId_(redoOf) : '';
  const guard = function () { return ckKey ? cache.get(ckKey) : null; };
  const res = redoOf ? reserveRedoId_(root, guard)
    : reserveId_('LAB-', function (prefix) { return maxSeq_(freshTable_('LabCases').rows, 'CaseID', prefix); }, guard);
  if (!res.duplicate) {
    const id = res.id;
    if (ckKey) cache.put(ckKey, id, 21600);
    try {
      const urls = [];
      photos.forEach(function (ph, i) { try { urls.push(saveLabPhoto_(id + '-photo' + (i + 1), ph)); } catch (e) { console.error(e); } });
      lines.forEach(function (l, i) {
        l.urls = [];
        (l.photos || []).forEach(function (ph, k) { try { l.urls.push(saveLabPhoto_(id + '-' + (i + 1) + '-photo' + (k + 1), ph)); } catch (e) { console.error(e); } });
      });
      const now = new Date();
      append_('LabCases', {
        CaseID: id, Date: now, Nurse: user.name, Doctor: doctorName, Clinic: clinic, Branch: branch, Patient: pName, FileNo: fileNum,
        NeededBy: needed, Urgent: payload.urgent ? 'نعم' : '', RedoOf: redoOf, RedoReason: redoOf ? str_(payload.redoReason) : '',
        RedoNote: redoOf ? clean_(payload.redoNote, 1000) : '', Attachments: urls.join(' '), ClientKey: clientKey,
        ScanDate: scan, Notes: clean_(payload.notes, 1000), Source: delivered ? 'إدخال سابق' : '', IteroNo: iteroNo
      });
      if (redoOf) highlightLastRow_('LabCases', id, '#FFE0B2'); // الإعادة برتقالية في الشيت
      lines.forEach(function (l, i) {
        append_('LabItems', { ItemID: id + '-' + (i + 1), CaseID: id, Lab: l.lab, LabType: (labs[l.lab] || {}).type || '', WorkType: l.workType,
          Material: l.material, Details: l.details, Status: delivered ? LAB_ST.PATIENT : LAB_ST.NEW, PatientAt: delivered ? now : '', Attachments: (l.urls || []).join(' '),
          RedoOfItem: l.redoOfItem || '', RedoReason: l.redoOfItem ? str_(payload.redoReason) : '' });
      });
    } catch (e) { if (ckKey) cache.remove(ckKey); throw e; }
    logAction_(id, redoOf ? 'إعادة للمعمل (' + redoOf + '): ' + payload.redoReason : (delivered ? 'حالة معمل سابقة (مسلّمة)' : isItero ? 'سكان iTero للمعمل (#' + iteroNo + ')' : 'حالة جديدة للمعمل'), user.name);
  }
  if (!res.duplicate && !delivered) {
    const body = 'رقم الحالة: ' + res.id + '\nرقم الملف: ' + fileNum + (pName ? ' — ' + pName : '') + '\nالطبيب: ' + doctorName + (clinic ? '\nالعيادة: ' + clinic : '') +
      (branch ? '\nالفرع: ' + branch : '') + '\nتاريخ السكان: ' + Utilities.formatDate(scan, TZ, 'yyyy-MM-dd') +
      '\nموعد المعمل: ' + Utilities.formatDate(needed, TZ, 'yyyy-MM-dd') + '\nبواسطة: ' + user.name +
      '\n\nالأعمال:\n- ' + lines.map(function (l) { return l.workType + (l.material ? ' (' + l.material + ')' : '') + ' · ' + l.lab + (l.details ? ' · ' + l.details : ''); }).join('\n- ') +
      (payload.notes ? '\n\nملاحظات: ' + str_(payload.notes) : '') +
      (redoOf ? '\n\n⚠️ إعادة (Remake) للحالة ' + redoOf + '\nالسبب: ' + payload.redoReason + (payload.redoNote ? '\nالمشكلة: ' + payload.redoNote : '') : '');
    nk_('lab'); notifyRole_('lab', (redoOf ? '⚠️ Remake - ' : (payload.urgent ? '🚨 حالة عاجلة للمعمل - ' : 'حالة جديدة للمعمل - ')) + res.id, body);
    if (redoOf) notifyUser_(doctorAccounts_()[doctorName], '⚠️ إعادة عمل معمل لمريضك - ' + res.id, body);
  }
  return res;
}

/* =====================================================================
 *  استيراد حالات فورم قوقل القديمة (مرة واحدة) — شغّل importLabCases من محرر Apps Script
 *  1) انسخ تبويب الحالات من شيت الفورم إلى تبويب جديد هنا اسمه LabImport (الصف الأول = العناوين)
 *  2) شغّل importLabCases — الحالات تُضاف برقمها القديم (مثل CASE-00012) وتُتخطى الموجودة (آمن للتكرار)
 * ===================================================================== */
const LAB_IMPORT_SHEET_ = 'LabImport';
function importLabCases() {
  const res = importLabCases_();
  try { SpreadsheetApp.getUi().alert('استيراد حالات المعمل: أُضيفت ' + res.added + ' حالة، وتُخطيت ' + res.skipped + (res.errors.length ? '\n\nملاحظات:\n' + res.errors.slice(0, 15).join('\n') : '')); } catch (e) { /* بدون واجهة */ }
  return res;
}
function importLabCases_() {
  const sh = ss_().getSheetByName(LAB_IMPORT_SHEET_);
  if (!sh) throw new Error('أنشئ تبويب ' + LAB_IMPORT_SHEET_ + ' والصق فيه حالات الفورم أولاً');
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return { added: 0, skipped: 0, errors: [] };
  const head = values[0].map(function (h) { return str_(h).toLowerCase(); });
  const col = function (re, not) { for (let i = 0; i < head.length; i++) if (re.test(head[i]) && !(not && not.test(head[i]))) return i; return -1; };
  const C = {
    id: col(/case\s*id|رقم الحالة/), file: col(/file|ملف/), branch: col(/branch|فرع/), doctor: col(/doctor|طبيب/),
    work: col(/work\s*type|نوع العمل/), material: col(/material|مادة|خامة/), lab: col(/\blab\b|معمل/, /due|date|status|remake|تاريخ|موعد|حالة/),
    scan: col(/scan|سكان/, /remake/), due: col(/due|موعد/), status: col(/status|حالة/, /remake|\bid\b|رقم/), delivered: col(/deliver|سُلِّم|تسليم/),
    notes: col(/note|ملاحظ/, /remake/), time: col(/timestamp|created|تاريخ الإنشاء|الطابع/), remake: col(/remake\s*reason|سبب الإعادة|remake/, /date|scan|note|to\b/)
  };
  if (C.file === -1) throw new Error('لم أجد عمود رقم الملف (File No.) في ' + LAB_IMPORT_SHEET_);
  const cell = function (r, k) { return C[k] === -1 ? '' : r[C[k]]; };
  const asDate = function (v) {
    if (isDate_(v)) return v;
    const t = str_(v); if (!t) return '';
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(t); // mm/dd/yyyy (فورم قوقل)
    const d = m ? new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]), 12) : new Date(t);
    return isNaN(d.getTime()) ? '' : d;
  };
  const labs = {};
  getLabs_().forEach(function (l) { labs[l.name] = l; });
  const existing = {};
  read_('LabCases').rows.forEach(function (c) { existing[str_(c.CaseID).toLowerCase()] = true; });
  const cases = [], items = [], errors = [];
  let skipped = 0, seq = 0;
  const stamp = Utilities.formatDate(new Date(), TZ, 'yyMMdd');
  values.slice(1).forEach(function (r, k) {
    const fileNo = clean_(cell(r, 'file'), 40);
    if (!fileNo) { if (r.some(function (v) { return str_(v); })) skipped++; return; }
    let id = clean_(cell(r, 'id'), 40);
    if (!id) id = 'IMP-' + stamp + '-' + ('000' + (++seq)).slice(-4);
    if (existing[id.toLowerCase()]) { skipped++; return; }
    existing[id.toLowerCase()] = true;
    const st = str_(cell(r, 'status')).toLowerCase(), dl = str_(cell(r, 'delivered')).toLowerCase();
    const status = /deliver.*patient|سُلِّم|للمريض/.test(st) || /^(yes|نعم|true)$/.test(dl) ? LAB_ST.PATIENT
      : /received|استلم|العيادة/.test(st) ? LAB_ST.DELIVERED
      : /still|at lab|المعمل/.test(st) ? LAB_ST.RECEIVED : LAB_ST.NEW;
    const scan = asDate(cell(r, 'scan')), created = asDate(cell(r, 'time')) || scan || new Date();
    const lab = str_(cell(r, 'lab'));
    let due = asDate(cell(r, 'due'));
    if (!due && scan) due = labDueFrom_(scan, [lab], labs);
    const remake = str_(cell(r, 'remake'));
    const doctor = str_(cell(r, 'doctor'));
    let clinic = '';
    try { clinic = doctor ? doctorClinic_({ name: '', clinic: '' }, doctor) : ''; } catch (e) { clinic = ''; }
    cases.push({ CaseID: id, Date: created, Nurse: 'استيراد الفورم', Doctor: doctor, Clinic: clinic, Branch: str_(cell(r, 'branch')) || (clinic ? clinicBranch_(clinic) : ''),
      Patient: '', FileNo: fileNo, NeededBy: due, ScanDate: scan, Notes: clean_(cell(r, 'notes'), 1000), Source: 'فورم قوقل',
      RedoReason: remake ? clean_(remake, 100) : '', RedoNote: remake ? 'Remake (من الفورم)' : '' });
    const now = new Date();
    items.push({ ItemID: id + '-1', CaseID: id, Lab: lab, LabType: (labs[lab] || {}).type || '', WorkType: str_(cell(r, 'work')), Material: str_(cell(r, 'material')),
      Details: '', Status: status, ReceivedAt: status !== LAB_ST.NEW ? created : '',
      DeliveredAt: status === LAB_ST.DELIVERED || status === LAB_ST.PATIENT ? now : '', PatientAt: status === LAB_ST.PATIENT ? now : '',
      RedoReason: remake ? clean_(remake, 100) : '', UpdatedBy: 'استيراد' });
    if (!doctor) errors.push('صف ' + (k + 2) + ': بدون طبيب (' + id + ')');
  });
  appendMany_('LabCases', cases);
  appendMany_('LabItems', items);
  if (cases.length) logAction_('', 'استيراد ' + cases.length + ' حالة معمل من الفورم', 'النظام');
  flushDirty_();
  return { added: cases.length, skipped: skipped, errors: errors };
}
/** إلحاق عدة صفوف دفعة واحدة (setValues) — أسرع بكثير من appendRow لكل صف */
function appendMany_(name, objs) {
  if (!objs.length) return;
  const sh = sheet_(name);
  let headers = MEMO_['hd:' + name];
  if (!headers) {
    const vals = [headerRow_(sh)];
    ensureHeaders_(sh, vals, SCHEMA[name]);
    headers = MEMO_['hd:' + name] = vals[0];
  }
  const rows = objs.map(function (o) { return headers.map(function (h) { return Object.prototype.hasOwnProperty.call(o, h) ? o[h] : ''; }); });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
  markDirty_(name);
}

/** الإرسالية الأساسية لسلسلة الإعادات (الرقم قبل -R) */
function labRootId_(id) {
  let c = labCaseRow_(id), guard = 0;
  while (c && str_(c.RedoOf) && guard++ < 20) { const up = labCaseRow_(str_(c.RedoOf)); if (!up) break; c = up; }
  return str_(c ? c.CaseID : id).replace(/-R\d+$/, '');
}
/** حجز رقم إعادة فرعي (ROOT-R1، R2…) بقفل قصير وعدّاد لكل إرسالية أساسية */
function reserveRedoId_(root, guard) {
  const lock = LockService.getDocumentLock() || LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('ERR_BUSY');
  try {
    const dup = guard ? guard() : null;
    if (dup) return { duplicate: true, id: dup };
    const props = PropertiesService.getScriptProperties();
    const key = 'rseq:' + root;
    const n = Math.max(Number(props.getProperty(key)) || 0, maxSeq_(freshTable_('LabCases').rows, 'CaseID', root + '-R')) + 1;
    props.setProperty(key, String(n));
    return { duplicate: false, id: root + '-R' + n };
  } finally { lock.releaseLock(); }
}

/** تلوين آخر صف مُلحق (إن كان هو صف المعرّف) — تمييز بصري في الشيت فقط */
function highlightLastRow_(name, id, color) {
  try {
    const sh = sheet_(name);
    const r = sh.getLastRow();
    if (r > 1 && str_(sh.getRange(r, 1).getValue()) === str_(id)) sh.getRange(r, 1, 1, sh.getLastColumn()).setBackground(color);
  } catch (e) { console.error(e); }
}

/** بحث بالرقم: رقم الملف (مطابق) أو رقم الحالة — للمعمل (التحديث) وللممرضة (الإعادة) من أي ممرضة */
function findLabCases_(user, q) {
  q = str_(q).toLowerCase();
  if (q.length < 2) return [];
  const now = Date.now();
  const byCase = {};
  read_('LabItems').rows.forEach(function (it) { (byCase[str_(it.CaseID)] = byCase[str_(it.CaseID)] || []).push(it); });
  return read_('LabCases').rows.filter(function (c) {
    return str_(c.CaseID) && (str_(c.FileNo).toLowerCase() === q || str_(c.CaseID).toLowerCase() === q || str_(c.IteroNo).toLowerCase() === q);
  }).map(function (c) { return mapLabCase_(c, byCase[str_(c.CaseID)] || [], now); })
    .sort(function (a, b) { return toMs_(b.date) - toMs_(a.date); }).slice(0, 30);
}

function labCaseRow_(id) {
  id = str_(id);
  return read_('LabCases').rows.filter(function (r) { return str_(r.CaseID) === id; })[0] || null;
}
function labItemsOf_(id) {
  id = str_(id);
  return read_('LabItems').rows.filter(function (r) { return str_(r.CaseID) === id; });
}
/** من يرى الإرسالية: الممرضة صاحبتها، الطبيب نفسه، المعمل، ومن لديه صلاحية متابعة المعمل */
function canSeeLab_(user, c) {
  if (SCOPE_BRANCH_ && !inScope_(str_(c.Branch) || clinicBranch_(c.Clinic))) return false;
  if (user.screen === 'lab' || (user.perms || []).indexOf('lab_view') !== -1) return true;
  if (user.screen === 'nurse') return str_(c.Nurse) === user.name;
  if (user.screen === 'doctor') return isMyDoctor_(user, str_(c.Doctor));
  return false;
}
function mapLabItem_(it, c, now) {
  const needed = toMs_(c && c.NeededBy);
  const done = LAB_DONE.indexOf(str_(it.Status)) !== -1;
  const exp = toMs_(it.ExpectedAt);
  return {
    id: str_(it.ItemID), caseId: str_(it.CaseID), lab: str_(it.Lab), labType: str_(it.LabType), workType: str_(it.WorkType), material: str_(it.Material), details: str_(it.Details),
    patientAt: it.PatientAt, attachments: str_(it.Attachments).split(/\s+/).filter(String),
    status: str_(it.Status) || LAB_ST.NEW, receivedAt: it.ReceivedAt, startedAt: it.StartedAt, externalLab: str_(it.ExternalLab), externalAt: it.ExternalAt,
    expectedAt: it.ExpectedAt, readyAt: it.ReadyAt, sentAt: it.SentAt, deliveredAt: it.DeliveredAt, cost: price_(it.Cost),
    redoOfItem: str_(it.RedoOfItem), redoReason: str_(it.RedoReason), updatedBy: str_(it.UpdatedBy),
    overdue: !done && !!needed && now > needed,
    externalLate: str_(it.Status) === LAB_ST.EXTERNAL && !!exp && now > exp + 864e5 - 1
  };
}
function caseStatus_(items) {
  if (!items.length) return LAB_ST.NEW;
  let min = LAB_ORDER.length;
  items.forEach(function (i) { min = Math.min(min, Math.max(0, LAB_ORDER.indexOf(i.status))); });
  return LAB_ORDER[min];
}
function mapLabCase_(c, items, now) {
  const its = items.map(function (it) { return mapLabItem_(it, c, now); });
  return {
    id: str_(c.CaseID), date: c.Date, nurse: str_(c.Nurse), doctor: str_(c.Doctor), clinic: str_(c.Clinic), branch: str_(c.Branch),
    patient: str_(c.Patient), fileNo: str_(c.FileNo), neededBy: c.NeededBy, urgent: isYes_(c.Urgent),
    scanDate: c.ScanDate, caseNotes: str_(c.Notes), source: str_(c.Source), iteroNo: str_(c.IteroNo),
    root: str_(c.CaseID).replace(/-R\d+$/, ''), remakeNo: Number((/-R(\d+)$/.exec(str_(c.CaseID)) || [])[1]) || 0,
    redoOf: str_(c.RedoOf), redoReason: str_(c.RedoReason), redoNote: str_(c.RedoNote),
    attachments: str_(c.Attachments).split(/\s+/).filter(String), items: its, status: caseStatus_(its),
    overdue: its.some(function (i) { return i.overdue; }), externalLate: its.some(function (i) { return i.externalLate; }),
    toReceive: its.some(function (i) { return i.status === LAB_ST.SENT; }),
    atClinic: its.some(function (i) { return i.status === LAB_ST.DELIVERED; }),
    labs: its.map(function (i) { return i.lab; }).filter(function (l, k, a) { return a.indexOf(l) === k; })
  };
}
function queryLabCases_(user, filters, opts) {
  filters = filters || {}; opts = opts || {};
  const now = Date.now();
  const byCase = {};
  read_('LabItems').rows.forEach(function (it) { (byCase[str_(it.CaseID)] = byCase[str_(it.CaseID)] || []).push(it); });
  const redone = {};
  read_('LabCases').rows.forEach(function (c) { if (str_(c.RedoOf)) (redone[str_(c.RedoOf)] = redone[str_(c.RedoOf)] || []).push(str_(c.CaseID)); });
  return read_('LabCases').rows.filter(function (c) {
    if (!str_(c.CaseID)) return false;
    if (filters.nurse && str_(c.Nurse) !== filters.nurse) return false;
    if (filters.doctorUser && !isMyDoctor_(filters.doctorUser, str_(c.Doctor))) return false;
    return canSeeLab_(user, c);
  }).map(function (c) {
    const o = mapLabCase_(c, byCase[str_(c.CaseID)] || [], now);
    o.redoneBy = redone[o.id] || [];
    return o;
  }).filter(function (o) {
    // الأرشيف: الإرساليات المستلمة الأقدم من 60 يوماً لا تُحمّل إلا عند الطلب
    return opts.archive || LAB_CLOSED.indexOf(o.status) === -1 || (now - toMs_(o.date)) < ARCHIVE_DAYS * 864e5;
  }).sort(function (a, b) { return toMs_(b.date) - toMs_(a.date); });
}
function labNotes_(id) {
  return read_('LabNotes').rows.filter(function (r) { return str_(r.CaseID) === str_(id); })
    .map(function (r) { return { time: r.Timestamp, item: str_(r.ItemID), author: str_(r.Author), role: str_(r.Role), message: str_(r.Message) }; })
    .sort(function (a, b) { return toMs_(a.time) - toMs_(b.time); });
}
function getLabCase_(user, id) {
  const c = labCaseRow_(id);
  if (!c) throw new Error('ERR_NOT_FOUND');
  if (!canSeeLab_(user, c)) throw new Error('ERR_FORBIDDEN');
  const o = mapLabCase_(c, labItemsOf_(id), Date.now());
  o.notes = labNotes_(id);
  o.redoneBy = read_('LabCases').rows.filter(function (r) { return str_(r.RedoOf) === o.id; }).map(function (r) { return str_(r.CaseID); });
  // سلسلة التتبع: الإرسالية الأساسية وكل إعاداتها بحالتها
  const now = Date.now();
  o.chain = read_('LabCases').rows.filter(function (r) { const id = str_(r.CaseID); return id === o.root || id.indexOf(o.root + '-R') === 0; })
    .map(function (r) { const m = mapLabCase_(r, labItemsOf_(str_(r.CaseID)), now); return { id: m.id, status: m.status, date: m.date, remakeNo: m.remakeNo, redoReason: m.redoReason }; })
    .sort(function (a, b) { return a.remakeNo - b.remakeNo; });
  if (o.redoOf) {
    const orig = labCaseRow_(o.redoOf);
    if (orig) o.origin = mapLabCase_(orig, labItemsOf_(o.redoOf), Date.now());
  }
  return o;
}
function addLabNote_(user, id, message, itemId) {
  const c = labCaseRow_(id);
  if (!c) throw new Error('ERR_NOT_FOUND');
  if (!canSeeLab_(user, c)) throw new Error('ERR_FORBIDDEN');
  message = clean_(message, 1000);
  if (!message) throw new Error('ERR_REQUIRED');
  append_('LabNotes', { Timestamp: new Date(), CaseID: str_(id), ItemID: str_(itemId), Author: user.name, Role: user.role, Message: message });
  return labNotes_(id);
}

/**
 * موظف المعمل يحدّث أسطراً (واحداً أو أكثر): action =
 *  receive (استلام) · start (بدء العمل داخلياً) · external (إرسال لمعمل خارجي: lab, expectedAt, cost) ·
 *  ready (جاهز — ومنه الرجوع من الخارجي) · send (أُرسل للعيادة) · reroute (تغيير المعمل: lab, note) · cost (تسجيل التكلفة)
 */
const LAB_ACTIONS = {
  receive:  { from: [LAB_ST.NEW], to: LAB_ST.RECEIVED, stamp: 'ReceivedAt' },
  start:    { from: [LAB_ST.NEW, LAB_ST.RECEIVED], to: LAB_ST.WORK, stamp: 'StartedAt' },
  external: { from: [LAB_ST.NEW, LAB_ST.RECEIVED, LAB_ST.WORK], to: LAB_ST.EXTERNAL, stamp: 'ExternalAt' },
  ready:    { from: [LAB_ST.NEW, LAB_ST.RECEIVED, LAB_ST.WORK, LAB_ST.EXTERNAL], to: LAB_ST.READY, stamp: 'ReadyAt' },
  send:     { from: [LAB_ST.READY], to: LAB_ST.SENT, stamp: 'SentAt' },
  // Received from Lab: العمل وصل العيادة · Delivered to Patient: سُلِّم للمريض (تُغلق الحالة)
  clinic:   { from: [LAB_ST.READY, LAB_ST.SENT], to: LAB_ST.DELIVERED, stamp: 'DeliveredAt' },
  patient:  { from: [LAB_ST.READY, LAB_ST.SENT, LAB_ST.DELIVERED], to: LAB_ST.PATIENT, stamp: 'PatientAt' },
  reroute:  { from: [LAB_ST.NEW, LAB_ST.RECEIVED, LAB_ST.WORK, LAB_ST.EXTERNAL], to: null },
  cost:     { from: LAB_ORDER, to: null }
};
function updateLabItems_(user, itemIds, action, data) {
  data = data || {};
  const def = LAB_ACTIONS[str_(action)];
  if (!def) throw new Error('ERR_BAD_ACTION');
  itemIds = (Array.isArray(itemIds) ? itemIds : [itemIds]).map(str_).filter(String);
  if (!itemIds.length) throw new Error('ERR_NO_ITEMS');
  const labs = {};
  getLabs_().forEach(function (l) { labs[l.name] = l; });
  const note = clean_(data.note, 500);
  const out = withLock_(function () {
    const t = read_('LabItems');
    const rows = t.rows.filter(function (r) { return itemIds.indexOf(str_(r.ItemID)) !== -1; });
    if (rows.length !== itemIds.length) throw new Error('ERR_NOT_FOUND');
    const now = new Date();
    const updates = rows.map(function (r) {
      const st = str_(r.Status) || LAB_ST.NEW;
      if (def.from.indexOf(st) === -1) throw new Error('ERR_BAD_TRANSITION');
      const o = { UpdatedBy: user.name };
      if (def.to) { o.Status = def.to; o[def.stamp] = now; }
      if (action === 'receive' || action === 'start' || action === 'ready') { if (!r.ReceivedAt) o.ReceivedAt = now; }
      if (action === 'patient' && !r.DeliveredAt) o.DeliveredAt = now;
      if ((action === 'clinic' || action === 'patient') && !r.ReadyAt) o.ReadyAt = now;
      if (action === 'external') {
        const ext = str_(data.lab);
        if (!labs[ext] || labs[ext].type !== 'خارجي') throw new Error('ERR_BAD_LAB');
        const exp = parseDay_(data.expectedAt, true);
        if (!exp) throw new Error('ERR_REQUIRED');
        o.ExternalLab = ext; o.ExpectedAt = exp; o.Lab = ext; o.LabType = 'خارجي';
        if (!r.ReceivedAt) o.ReceivedAt = now;
      }
      if (action === 'reroute') {
        const to = str_(data.lab);
        if (!labs[to]) throw new Error('ERR_BAD_LAB');
        o.Lab = to; o.LabType = labs[to].type;
      }
      if (action === 'external' || action === 'cost') {
        if (data.cost !== undefined && data.cost !== '' && data.cost !== null) {
          const c = num_(data.cost);
          if (!(c >= 0 && c <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE');
          o.Cost = round2_(c);
        } else if (action === 'cost') throw new Error('ERR_REQUIRED');
      }
      return { row: r, obj: o };
    });
    setMany_(t, updates);
    const cases = {};
    rows.forEach(function (r) { cases[str_(r.CaseID)] = (cases[str_(r.CaseID)] || []).concat(str_(r.ItemID)); });
    Object.keys(cases).forEach(function (cid) {
      const label = { receive: 'استلام', start: 'بدء العمل', external: 'إرسال لمعمل خارجي: ' + str_(data.lab), ready: 'جاهز', send: 'أُرسل للعيادة',
        clinic: 'وصل العيادة (Received from Lab)', patient: 'سُلِّم للمريض (Delivered to Patient)', reroute: 'تحويل إلى ' + str_(data.lab), cost: 'تسجيل تكلفة' }[action];
      logAction_(cid, 'معمل — ' + label + ' (' + cases[cid].join('، ') + ')', user.name);
      if (note) append_('LabNotes', { Timestamp: now, CaseID: cid, ItemID: cases[cid].join(','), Author: user.name, Role: user.role, Message: note });
    });
    return Object.keys(cases);
  });
  // جاهز / أُرسل للعيادة: إشعار الممرضة والطبيب
  if (action === 'ready' || action === 'send') {
    out.forEach(function (cid) {
      const c = labCaseRow_(cid); if (!c) return;
      const subj = (action === 'ready' ? 'عمل المعمل جاهز - ' : 'أُرسل عمل المعمل للعيادة - ') + cid;
      const body = 'المريض: ' + str_(c.Patient) + ' — ملف ' + str_(c.FileNo) + '\nالطبيب: ' + str_(c.Doctor) +
        (action === 'send' ? '\n\nيرجى تأكيد الاستلام من داخل النظام عند الوصول.' : '');
      nk_('lab'); notifyUser_(str_(c.Nurse), subj, body);
      notifyUser_(doctorAccounts_()[str_(c.Doctor)], subj, body);
    });
  }
  return out.map(function (cid) { return getLabCase_(user, cid); });
}

/** الممرضة تؤكد استلام ما أُرسل للعيادة من هذه الإرسالية */
function confirmLabReceipt_(user, id) {
  const c = labCaseRow_(id);
  if (!c || str_(c.Nurse) !== user.name) throw new Error('ERR_NOT_FOUND');
  withLock_(function () {
    const t = read_('LabItems');
    const rows = t.rows.filter(function (r) { return str_(r.CaseID) === str_(id) && str_(r.Status) === LAB_ST.SENT; });
    if (!rows.length) throw new Error('ERR_BAD_TRANSITION');
    const now = new Date();
    setMany_(t, rows.map(function (r) { return { row: r, obj: { Status: LAB_ST.DELIVERED, DeliveredAt: now, UpdatedBy: user.name } }; }));
    logAction_(str_(id), 'استلام عمل المعمل في العيادة', user.name);
  });
  return getLabCase_(user, id);
}

/** تنبيه المعمل على إرسالية متأخرة (الجودة / الإدارة) */
function nudgeLab_(user, id, message) {
  const c = labCaseRow_(id);
  if (!c) throw new Error('ERR_NOT_FOUND');
  message = clean_(message, 500) || 'يرجى الإسراع — الإرسالية تجاوزت الموعد المطلوب.';
  append_('LabNotes', { Timestamp: new Date(), CaseID: str_(id), ItemID: '', Author: user.name, Role: user.role, Message: '⏰ ' + message });
  nk_('lab'); notifyRole_('lab', '⏰ متابعة إرسالية متأخرة - ' + id, user.name + ' (' + user.role + '): ' + message + '\n\nالمريض: ' + str_(c.Patient) + ' — ملف ' + str_(c.FileNo));
  return labNotes_(id);
}

/**
 * مؤشرات المعمل للفترة (حسب تاريخ الإرسالية): زمن الإنجاز، الالتزام بالموعد، الإعادات وأسبابها،
 * مقارنة المعامل (داخلي/خارجي) وأنواع الأعمال، التكلفة، والمتأخرات الآن.
 */
function getLabStats_(user, opts) {
  opts = opts || {};
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  const now = Date.now(), D = 864e5;
  const cases = {};
  read_('LabCases').rows.forEach(function (c) { if (str_(c.CaseID) && (!SCOPE_BRANCH_ || inScope_(str_(c.Branch) || clinicBranch_(c.Clinic)))) cases[str_(c.CaseID)] = c; });
  const items = read_('LabItems').rows.filter(function (it) { return cases[str_(it.CaseID)]; });
  const inRange = function (c) { const ms = toMs_(c.Date); return (!from || ms >= from.getTime()) && (!to || ms <= to.getTime()); };
  // الأسطر التي أُعيدت: كل سطر إعادة يشير لسطره الأصلي — تُحسب الإعادة على معمل/نوع السطر الأصلي
  const redoneItem = {}, reasons = {};
  items.forEach(function (it) {
    if (!str_(it.RedoOfItem)) return;
    redoneItem[str_(it.RedoOfItem)] = str_(it.RedoReason);
    if (inRange(cases[str_(it.CaseID)])) reasons[str_(it.RedoReason) || 'أخرى'] = (reasons[str_(it.RedoReason) || 'أخرى'] || 0) + 1;
  });
  function bucket() { return { items: 0, done: 0, onTime: 0, withDue: 0, days: [], redo: 0, cost: 0, overdue: 0 }; }
  function avg(a) { return a.length ? round1_(a.reduce(function (x, y) { return x + y; }, 0) / a.length) : null; }
  const sum = bucket(), byLab = {}, byType = {}, byMat = {}, byKind = { 'داخلي': bucket(), 'خارجي': bucket() };
  let redoCases = 0, caseCount = 0;
  Object.keys(cases).forEach(function (id) { if (inRange(cases[id])) { caseCount++; if (str_(cases[id].RedoOf)) redoCases++; } });
  const overdueNow = [];
  items.forEach(function (it) {
    const c = cases[str_(it.CaseID)];
    const m = mapLabItem_(it, c, now);
    if (m.overdue || m.externalLate) overdueNow.push({ caseId: m.caseId, item: m.id, patient: str_(c.Patient), fileNo: str_(c.FileNo), doctor: str_(c.Doctor),
      lab: m.lab, workType: m.workType, status: m.status, neededBy: c.NeededBy, expectedAt: m.expectedAt, externalLate: m.externalLate,
      daysLate: round1_((now - (m.externalLate ? toMs_(m.expectedAt) : toMs_(c.NeededBy))) / D) });
    if (!inRange(c)) return;
    const kind = str_(it.LabType) === 'خارجي' ? 'خارجي' : 'داخلي';
    const mat = m.material || '—';
    [sum, byLab[m.lab] = byLab[m.lab] || bucket(), byType[m.workType] = byType[m.workType] || bucket(), byMat[mat] = byMat[mat] || bucket(), byKind[kind]].forEach(function (b) {
      b.items++;
      if (m.overdue) b.overdue++;
      if (m.cost) b.cost = round2_(b.cost + m.cost);
      if (redoneItem[m.id] !== undefined) b.redo++;
      const readyMs = toMs_(m.readyAt);
      if (readyMs) {
        b.done++;
        b.days.push((readyMs - toMs_(m.receivedAt || c.Date)) / D);
        if (toMs_(c.NeededBy)) { b.withDue++; if (readyMs <= toMs_(c.NeededBy)) b.onTime++; }
      }
    });
  });
  function out(name, b) {
    return { name: name, items: b.items, done: b.done, avgDays: avg(b.days), onTimeRate: b.withDue ? Math.round(b.onTime / b.withDue * 100) : null,
      redo: b.redo, redoRate: b.items ? Math.round(b.redo / b.items * 100) : 0, cost: b.cost, overdue: b.overdue };
  }
  function list(m) { return Object.keys(m).map(function (k) { return out(k, m[k]); }).sort(function (a, b) { return b.items - a.items; }); }
  const labTypes = {}, labDays = {}, defDays = labTurnaroundDefault_();
  getLabs_().forEach(function (l) { labTypes[l.name] = l.type; labDays[l.name] = l.turnaround || defDays; });
  // اتجاه 6 أشهر: عدد الأسطر ومتوسط أيام الإنجاز
  const trend = [], nowD = new Date();
  for (let i = 5; i >= 0; i--) {
    const mth = Utilities.formatDate(new Date(nowD.getFullYear(), nowD.getMonth() - i, 15), TZ, 'yyyy-MM');
    const its = items.filter(function (it) { return monthOf_(cases[str_(it.CaseID)].Date) === mth; });
    const ds = its.filter(function (it) { return toMs_(it.ReadyAt); }).map(function (it) { return (toMs_(it.ReadyAt) - toMs_(it.ReceivedAt || cases[str_(it.CaseID)].Date)) / D; });
    trend.push({ month: mth, items: its.length, avgDays: avg(ds) || 0 });
  }
  const openBy = {};
  items.forEach(function (it) { const st = str_(it.Status) || LAB_ST.NEW; openBy[st] = (openBy[st] || 0) + 1; });
  return {
    from: from, to: to, generatedAt: new Date(),
    summary: Object.assign(out('', sum), { cases: caseCount, redoCases: redoCases }),
    // setDays = أيام التنفيذ المحددة للمعمل مقابل avgDays الفعلي — لمعرفة الأيام الحقيقية لكل معمل مع الوقت
    labs: list(byLab).map(function (x) { x.type = labTypes[x.name] || ''; x.setDays = labDays[x.name] || defDays; return x; }),
    workTypes: list(byType), materials: list(byMat), turnaround: defDays, kinds: [out('داخلي', byKind['داخلي']), out('خارجي', byKind['خارجي'])],
    reasons: Object.keys(reasons).map(function (k) { return { reason: k, count: reasons[k] }; }).sort(function (a, b) { return b.count - a.count; }),
    overdueNow: overdueNow.sort(function (a, b) { return b.daysLate - a.daysLate; }), byStatus: openBy, trend: trend
  };
}

/* =====================================================================
 *  عُهدة العيادة — الأدوات على حساب الشركة (ليست مستهلكاً للطبيب)
 *  الكتالوج: Ownership = عهدة · Serialized = نعم (مثل الهاندبيس اللو/الهاي)
 *  المعيار لكل عيادة (ClinicStandards) ← الصرف (Assets، سطر لكل رقم تسلسلي) ←
 *  بلاغ الممرضة (AssetTickets) ← التموين: استلام بصورة الحالة ← قابلة للتصليح / تالفة / مفقودة ← بديل يدوي
 * ===================================================================== */
const AS_ST = { IN: 'في العيادة', REPORTED: 'مُبلَّغ عنها — في العيادة', SPARE: 'احتياطي جاهز', SENT: 'مُرسلة للتموين', REPAIR: 'قيد الصيانة', DAMAGED: 'تالفة', LOST: 'مفقودة' };
const TK_ST = { NEW: 'بلاغ جديد', RECEIVED: 'استلمها التموين', REPAIR: 'قيد الصيانة', RETURNED: 'رجعت للعيادة', SWAPPED: 'استُبدلت فوراً', DAMAGED: 'تالفة', LOST: 'مفقودة' };
const TK_OPEN = [TK_ST.NEW, TK_ST.RECEIVED, TK_ST.REPAIR];
/** المخزون الاحتياطي للتموين: القطع المستبدَلة (تحت التصليح ثم جاهزة) والاحتياطي — خارج عهدة أي عيادة */
const SPARE_POOL_ = 'المخزون الاحتياطي';
const ASSET_PROBLEMS = ['خربانة', 'كفاءتها متدنية', 'مفقودة', 'أخرى'];

function isAssetOwnership_(v) { return /عهد|asset|company|شركة|custody/i.test(str_(v)); }

function assetCatalog_() {
  const out = {};
  getCatalog_(true).forEach(function (c) { if (c.asset) out[c.name] = { name: c.name, serialized: !!c.serialized, price: c.price || 0, category: c.category, aliases: c.aliases || [] }; });
  return out;
}
/**
 * العيادات التي يرى المستخدم عهدتها: الممرضة عياداتها المحددة فقط (بدون تحديد = عيادات أطبائها، وبدون ربط = لا شيء)،
 * الطبيب عيادات سجله، والتموين والجودة والتنفيذية والأدمن الكل
 */
function assetClinicsFor_(user) {
  const all = getClinics_().filter(function (c) { return inScope_(c.branch); }).map(function (c) { return c.name; });
  if (user.screen === 'nurse') {
    // العيادات المحددة للممرضة في المستخدمين هي المرجع؛ عيادات أطبائها فقط إذا ما تحدد لها شيء
    const mine = userClinics_(user).slice();
    if (!mine.length) nurseDoctors_(user.name).forEach(function (n) { const c = doctorClinic_({ name: '', clinic: '' }, n); if (c && mine.indexOf(c) === -1) mine.push(c); });
    return mine.filter(function (c) { return all.indexOf(c) !== -1; });
  }
  if (user.screen === 'doctor') {
    const names = (doctorNamesFor_(user) || []);
    const out = [];
    names.forEach(function (n) { const c = doctorClinic_({ name: '', clinic: '' }, n); if (c && out.indexOf(c) === -1) out.push(c); });
    return out;
  }
  return all;
}
function doctorNamesFor_(user) {
  try { return allDoctors_().filter(function (d) { return isMyDoctor_(user, d.name); }).map(function (d) { return d.name; }); } catch (e) { return []; }
}

function getAssetConfig_(user) {
  const cat = assetCatalog_();
  return { items: Object.keys(cat).map(function (k) { return cat[k]; }), problems: ASSET_PROBLEMS, clinics: assetClinicsFor_(user),
    canIssue: user.screen === 'procurement' || (user.perms || []).indexOf('users') !== -1 };
}

function mapAsset_(r) {
  return { id: str_(r.AssetID), item: str_(r.Item), serial: str_(r.Serial), clinic: str_(r.Clinic), branch: str_(r.Branch),
    qty: Math.max(1, Math.floor(num_(r.Qty)) || 1), status: str_(r.Status) || AS_ST.IN, issuedAt: r.IssuedAt, cost: price_(r.Cost) || 0,
    ticket: str_(r.TicketID), notes: str_(r.Notes), doctor: str_(r.Doctor), request: str_(r.RequestID) };
}

/**
 * حوكمة طلب أدوات العهدة (للممرضة المرتبطة بعيادة من «المستخدمين»):
 * المسموح = المعيار − (الموجود في العيادة + عند التموين/الصيانة) − المطلوب في طلبات مفتوحة لم يُصرف بعد.
 * التالفة/المفقودة تخرج من الحساب فتفتح مجال التعويض، ويُربط الطلب ببلاغها.
 * أداة بلا معيار للعيادة: لا تُقيَّد (التموين يحدد المعيار من «العهدة والمعيار»).
 */
function checkAssetStandard_(user, clinic, items) {
  if (user.screen !== 'nurse' || !clinic || !userClinics_(user).length) return [];
  const cat = assetCatalog_();
  const want = items.filter(function (it) { return cat[it.name]; });
  if (!want.length) return [];
  const std = {};
  read_('ClinicStandards').rows.forEach(function (r) { if (str_(r.Clinic) === clinic && str_(r.Item)) std[str_(r.Item)] = Math.floor(num_(r.StandardQty)) || 0; });
  const branch = clinicBranch_(clinic);
  const assets = read_('Assets').rows.map(mapAsset_).filter(function (a) { return a.id && a.clinic === clinic && (!a.branch || !branch || a.branch === branch); });
  const open = requestRows_().filter(function (r) { const st = str_(r.Status); return str_(r.Clinic) === clinic && st !== ST.RECEIVED && !isOff_(st); });
  const out = [];
  want.forEach(function (it) {
    const s = std[it.name];
    if (!(s > 0)) return;
    const have = assets.filter(function (a) { return a.item === it.name && a.status !== AS_ST.DAMAGED && a.status !== AS_ST.LOST; }).reduce(function (x, a) { return x + a.qty; }, 0);
    let pending = 0;
    open.forEach(function (r) {
      const rid = str_(r.RequestID);
      const asked = itemsOf_(rid).filter(function (x) { return str_(x.ItemName) === it.name; }).reduce(function (x, l) { return x + (Number(l.RequestedQty) || 0); }, 0);
      if (!asked) return;
      const issued = assets.filter(function (a) { return a.item === it.name && a.request.split('#')[0] === rid; }).reduce(function (x, a) { return x + a.qty; }, 0);
      pending += Math.max(0, asked - issued);
    });
    const left = Math.max(0, s - have - pending);
    if (it.qty > left) throw new Error('ERR_ASSET_OVER_STD:item=' + it.name + ';clinic=' + clinic + ';std=' + s + ';have=' + have + ';pending=' + pending + ';left=' + left);
  });
  // ربط التعويض: بلاغات تالفة/مفقودة لنفس الأداة في العيادة ولم يُصرف لها بديل
  read_('AssetTickets').rows.forEach(function (r) {
    const st = str_(r.Status), it = want.filter(function (w) { return w.name === str_(r.Item); })[0];
    if (!it || str_(r.Clinic) !== clinic || str_(r.ReplacementAssetID) || (st !== TK_ST.DAMAGED && st !== TK_ST.LOST)) return;
    if (out.filter(function (o) { return o.item === it.name; }).length >= it.qty) return;
    out.push({ item: it.name, ticket: str_(r.TicketID), status: st, serial: str_(r.Serial) });
  });
  return out;
}

/** عهدة العيادات: لكل عيادة ولكل أداة: المعيار، الموجود في العيادة، الغائب (عند التموين/الصيانة)، والنقص */
function getClinicAssets_(user, opts) {
  opts = opts || {};
  const allowed = assetClinicsFor_(user);
  const want = str_(opts.clinic);
  const clinics = getClinics_().filter(function (c) { return allowed.indexOf(c.name) !== -1 && inScope_(c.branch) && (!want || c.name === want); });
  const std = {};
  read_('ClinicStandards').rows.forEach(function (r) {
    const q = Math.floor(num_(r.StandardQty));
    if (str_(r.Clinic) && str_(r.Item) && q > 0) (std[str_(r.Clinic)] = std[str_(r.Clinic)] || {})[str_(r.Item)] = q;
  });
  const byClinic = {};
  read_('Assets').rows.forEach(function (r) {
    const a = mapAsset_(r);
    if (!a.id || a.status === AS_ST.DAMAGED || a.status === AS_ST.LOST) return;
    // العيادة نفسها قد تتكرر باسمها في فرعين (مثل Sterilization): التجميع بالاسم + الفرع
    const k = a.clinic + '|' + (a.branch || clinicBranch_(a.clinic));
    ((byClinic[k] = byClinic[k] || {})[a.item] = byClinic[k][a.item] || []).push(a);
  });
  return clinics.map(function (c) {
    const s = std[c.name] || {}, have = byClinic[c.name + '|' + c.branch] || {};
    const names = Object.keys(s).concat(Object.keys(have).filter(function (k) { return !(k in s); }));
    const items = names.map(function (item) {
      const list = have[item] || [];
      const here = function (a) { return a.status === AS_ST.IN || a.status === AS_ST.REPORTED; };
      const inClinic = list.filter(here).reduce(function (x, a) { return x + a.qty; }, 0);
      const reported = list.filter(function (a) { return a.status === AS_ST.REPORTED; }).reduce(function (x, a) { return x + a.qty; }, 0);
      const away = list.filter(function (a) { return !here(a); }).reduce(function (x, a) { return x + a.qty; }, 0);
      const standard = s[item] || 0;
      // النقص الفعلي = المعيار − (الموجود + ما عند التموين/الصيانة): الأداة تحت التصليح ليست نقصاً يُطلب له بديل
      return { item: item, standard: standard, inClinic: inClinic, reported: reported, away: away, shortage: Math.max(0, standard - inClinic), canOrder: Math.max(0, standard - inClinic - away), assets: list };
    }).sort(function (a, b) { return b.shortage - a.shortage || a.item.localeCompare(b.item); });
    // أطباء العيادة (من سجل الأطباء + من صُرفت عليه عهدة فيها) وما عليه من عهدة — لضبط الحساب
    const docs = {};
    clinicDoctors_(c.name).forEach(function (d) { docs[d] = { name: d, units: 0, value: 0, items: {} }; });
    Object.keys(have).forEach(function (item) {
      have[item].forEach(function (a) {
        if (!a.doctor) return;
        const d = docs[a.doctor] || (docs[a.doctor] = { name: a.doctor, units: 0, value: 0, items: {} });
        d.units += a.qty; d.value = round2_(d.value + a.cost * a.qty); d.items[item] = (d.items[item] || 0) + a.qty;
      });
    });
    const doctors = Object.keys(docs).map(function (k) {
      const d = docs[k];
      return { name: d.name, units: d.units, value: d.value, items: Object.keys(d.items).map(function (i) { return { item: i, qty: d.items[i] }; }) };
    }).sort(function (a, b) { return b.units - a.units || a.name.localeCompare(b.name); });
    return { clinic: c.name, branch: c.branch, items: items, shortage: items.reduce(function (x, i) { return x + i.shortage; }, 0), doctors: doctors };
  });
}

/**
 * صنف عهدة (مثل الهاندبيس) تطلبه الممرضة ضمن طلب طبيب: عند إرساله يُسجَّل عهدة في عيادة الطلب مصروفة على الطبيب
 * (قطعة لكل وحدة للأداة ذات الرقم التسلسلي — يُكمل التموين الرقم من «العهدة»). إلغاء الشحنة يحذفها.
 */
/**
 * الأجهزة والأدوات (Ownership = عهدة) عند الإرسال: التموين يختار بجانب الصنف
 *   custody = عهدة العيادة (بلا طبيب) · doctor = على حساب طبيب (يظهر في «العهدة المصروفة عليه» بتقرير الطبيب)
 * والصنف ذو الرقم التسلسلي (Serialized = نعم) يلزمه رقم لكل قطعة — غير المسلسل بلا أرقام.
 * طلب بلا اختيار (واجهة قديمة): كما كان — عهدة على طبيب الطلب إن وُجد.
 */
const ASSET_MODES_ = ['custody', 'doctor'];
function assetChoices_(req, lines) {
  const cat = assetCatalog_();
  const docs = {};
  allDoctors_().forEach(function (d) { docs[d.name] = true; });
  const known = {};
  read_('Assets').rows.forEach(function (r) { const s = str_(r.Serial).toLowerCase(); if (s) known[s] = true; });
  const seen = {};
  lines.forEach(function (l) {
    const a = cat[l.name];
    if (!a) { l.asset = null; return; }
    if (!l.asset) return; // واجهة قديمة
    const mode = str_(l.asset.mode);
    if (ASSET_MODES_.indexOf(mode) === -1) throw new Error('ERR_ASSET_MODE:' + l.name);
    const doctor = mode === 'doctor' ? clean_(l.asset.doctor, 120) || req.doctor : '';
    if (mode === 'doctor' && !docs[doctor]) throw new Error('ERR_ASSET_DOCTOR:' + l.name);
    let serials = [];
    if (a.serialized) {
      serials = (Array.isArray(l.asset.serials) ? l.asset.serials : str_(l.asset.serials).split(/[\n,،]+/)).map(function (x) { return clean_(x, 80); }).filter(String);
      if (serials.length !== l.qty) throw new Error('ERR_SERIAL_REQUIRED:' + l.name);
      serials.forEach(function (x) {
        const k = x.toLowerCase();
        if (seen[k]) throw new Error('ERR_SERIAL_DUP:' + x);
        if (known[k]) throw new Error('ERR_SERIAL_EXISTS:' + x);
        seen[k] = true;
      });
    }
    l.asset = { mode: mode, doctor: doctor, serials: serials };
  });
}
function custodyFromShipment_(req, lines, batch, user, now) {
  if (!req.doctor && !lines.some(function (l) { return l.asset; })) return;
  const cat = assetCatalog_();
  const c = getClinics_().filter(function (x) { return x.name === req.clinic; })[0];
  const recs = [];
  lines.forEach(function (l) {
    const a = cat[l.name];
    if (!a) return;
    const ch = l.asset; // اختيار التموين (أو null = السلوك القديم: على طبيب الطلب)
    if (!ch && !req.doctor) return;
    const doctor = ch ? ch.doctor : req.doctor;
    const n = a.serialized ? l.qty : 1;
    for (let i = 0; i < n; i++) {
      const id = reserveId_('AST-', function (prefix) { return maxSeq_(freshTable_('Assets').rows.concat(recs.map(function (r) { return { AssetID: r.AssetID }; })), 'AssetID', prefix); }).id;
      const serial = ch && ch.serials.length ? ch.serials[i] : '';
      recs.push({ AssetID: id, Item: l.name, Serial: serial, Clinic: req.clinic, Branch: (c && c.branch) || req.branch, Qty: a.serialized ? 1 : l.qty,
        Status: AS_ST.IN, IssuedAt: now, IssuedBy: user.name, Cost: a.price || 0,
        Notes: (ch ? (ch.mode === 'custody' ? 'عهدة العيادة' : 'على حساب الطبيب ' + doctor) + ' — ' : '') + 'من الطلب ' + req.id + (a.serialized && !serial ? ' — أدخل الرقم التسلسلي' : ''),
        UpdatedAt: now, UpdatedBy: user.name, Doctor: doctor || '', RequestID: req.id + '#' + batch });
    }
  });
  if (!recs.length) return;
  // عهدة العيادة تعوّض أقدم بلاغ تالف/مفقود لنفس الأداة بلا بديل
  const tt = read_('AssetTickets'), upd = [];
  recs.forEach(function (rec) {
    if (rec.Doctor) return;
    const tk = tt.rows.filter(function (r) { return str_(r.Item) === rec.Item && str_(r.Clinic) === rec.Clinic && !str_(r.ReplacementAssetID) && [TK_ST.DAMAGED, TK_ST.LOST].indexOf(str_(r.Status)) !== -1 && upd.every(function (u) { return u.row !== r; }); })[0];
    if (tk) { upd.push({ row: tk, obj: { ReplacementAssetID: rec.AssetID, UpdatedBy: user.name } }); rec.Notes += ' — بديل للبلاغ ' + str_(tk.TicketID); }
  });
  appendMany_('Assets', recs);
  if (upd.length) setMany_(tt, upd);
  logAction_(req.id, 'صرف أجهزة/أدوات: ' + recs.map(function (r) { return r.Item + (r.Qty > 1 ? ' ×' + r.Qty : '') + (r.Serial ? ' [' + r.Serial + ']' : '') + ' — ' + (r.Doctor ? 'على حساب ' + r.Doctor : 'عهدة العيادة'); }).join('، '), user.name);
}
/** إلغاء شحنة: عهدتها التي صُرفت منها تُحذف (إن لم يُفتح عليها بلاغ) */
function removeShipmentCustody_(requestId, batch) {
  const key = requestId + '#' + batch;
  const t = freshTable_('Assets');
  if (!('RequestID' in t.col)) return;
  t.rows.filter(function (r) { return str_(r.RequestID) === key && !hasOpenAssetTicket_(str_(r.AssetID)); })
    .sort(function (a, b) { return b._row - a._row; })
    .forEach(function (r) { sheet_('Assets').deleteRow(r._row); });
  markDirty_('Assets');
}

/* حسبة الأطباء (المالية): لكل طبيب ما يُحسب عليه من طلباته — يطبَّق على كل طلباته السابقة واللاحقة في تقريره */
function getDoctorCharges_(user) {
  return allDoctors_().map(function (d) { return { name: d.name, clinic: d.clinic, specialty: d.specialty, charge: d.charge }; })
    .sort(function (a, b) { return a.name.localeCompare(b.name); });
}
function setDoctorCharge_(user, doctor, charge) {
  doctor = str_(doctor); charge = str_(charge);
  if (!Object.prototype.hasOwnProperty.call(CHARGE_, charge)) throw new Error('ERR_BAD_CHARGE');
  withLock_(function () {
    const t = tableWithCols_('Doctors');
    const row = t.rows.filter(function (r) { return str_(r.DoctorName) === doctor; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const was = chargeOf_(row.ChargeTypes);
    if (was === charge) return;
    setCells_(t, row, { ChargeTypes: CHARGE_[charge] });
    logAction_('', 'حسبة الطبيب ' + doctor + ': ' + CHARGE_[was] + ' ← ' + CHARGE_[charge], user.name);
  });
  resetMemo_();
  return getDoctorCharges_(user).filter(function (d) { return d.name === doctor; })[0];
}

/* =====================================================================
 *  إعدادات النظام (بدل تعديل الشيت): العيادات والفروع، المعامل وقوائمها، مفاتيح Settings، أسئلة الاستبيان
 *  الأدمن يرى كل شيء · المالية: آخر موعد للطلبات القديمة · المعمل: معمل الآيتيرو وأيام التنفيذ
 *  كل تعديل يُسجَّل في Log باسم من عدّله
 * ===================================================================== */
const SETTING_KEYS_ = {
  ReceiptIssueFinanceLimit: { roles: ['admin', 'finance'], kind: 'int', min: 0, max: 1000000, note: 'مشاكل الاستلام: فوق هذه القيمة (ر.س) يلزم اعتماد المالية بعد التموين — الافتراضي 500' },
  ReceiptIssueDays:  { roles: ['admin'], kind: 'int', min: 1, max: 60, note: 'مهلة «تصحيح الاستلام» بعد التوقيع (أيام) — الافتراضي 7' },
  DriverEmail:       { roles: ['admin'], kind: 'email', note: 'إيميل السواق — يصله تنبيه البوكسات الجاهزة للنقل' },
  AppUrl:            { roles: ['admin'], kind: 'url', note: 'رابط الموقع الذي يدخل منه الفريق — زر «افتح الطلب» في الإيميلات يفتح الطلب مباشرة' },
  ReturnHistoryEnabled: { roles: ['admin'], kind: 'yesno', note: 'فتح إدخال المرتجعات السابقة بأثر رجعي؛ الخصم فقط عند استلام التموين' },
  BackdateUntil:     { roles: ['admin', 'finance'], kind: 'date', note: 'آخر يوم لإدخال الطلبات السابقة بأثر رجعي (YYYY-MM-DD) — off يقفلها' },
  IteroLab:          { roles: ['admin', 'lab'], kind: 'lab', note: 'معمل سكانات iTero' },
  LabTurnaroundDays: { roles: ['admin', 'lab'], kind: 'int', min: 1, max: 120, note: 'أيام تنفيذ المعمل الافتراضية' },
  SurveyEnabled:     { roles: ['admin'], kind: 'yesno', note: 'استبيان الأطباء مفعّل' },
  SurveyEveryDays:   { roles: ['admin'], kind: 'int', min: 7, max: 365, note: 'الاستبيان كل كم يوم' },
  SurveyOpenDays:    { roles: ['admin'], kind: 'int', min: 1, max: 60, note: 'كم يوم يبقى الاستبيان مفتوحاً' },
  SurveyStart:       { roles: ['admin'], kind: 'date', note: SURVEY_START_NOTE_ }
};
function settingsRole_(user) { return (user.perms || []).indexOf('users') !== -1 ? 'admin' : user.screen; }
function settingValue_(key) {
  let v = getSetting_(key, '');
  if (v instanceof Date) v = riyadh_(v.getTime()).slice(0, 10);
  return str_(v).replace(/^'/, '');
}
function getSettingsAdmin_(user) {
  const role = settingsRole_(user);
  const keys = {};
  Object.keys(SETTING_KEYS_).forEach(function (k) { if (SETTING_KEYS_[k].roles.indexOf(role) !== -1) keys[k] = settingValue_(k) || (k === 'ReturnHistoryEnabled' ? 'لا' : ''); });
  const out = { role: role, keys: keys, defaults: { LabTurnaroundDays: LAB_TURNAROUND_DEFAULT, SurveyEveryDays: 50, SurveyOpenDays: 10, BackdateUntil: BACKDATE_UNTIL_DEFAULT_ } };
  if ('IteroLab' in keys) out.labNames = getLabs_().map(function (l) { return l.name; });
  if (role !== 'admin') return out;
  out.branches = getBranches_();
  out.extraBranches = extraBranches_();
  out.clinics = read_('Clinics').rows.filter(function (r) { return str_(r.ClinicName); })
    .map(function (r) { return { name: str_(r.ClinicName), branch: str_(r.Branch), type: str_(r.Type) }; });
  out.labs = read_('Labs').rows.filter(function (r) { return str_(r.LabName); }).map(function (r) {
    const d = Math.floor(num_(r.TurnaroundDays));
    return { name: str_(r.LabName), type: /خارج|external/i.test(str_(r.Type)) ? 'خارجي' : 'داخلي', email: str_(r.Email), phone: str_(r.Phone),
      active: str_(r.Active) === '' || isYes_(r.Active), turnaround: d >= 1 && d <= 120 ? d : '' };
  });
  out.workTypes = getLabWorkTypes_();
  out.materials = getLabMaterials_();
  out.questions = read_('SurveyQuestions').rows.filter(function (r) { return str_(r.QID); }).map(function (r) {
    return { qid: str_(r.QID), question: str_(r.Question), questionEn: str_(r.QuestionEn), type: str_(r.Type) || 'stars', section: str_(r.Section),
      required: !/^(لا|no|0|false)$/i.test(str_(r.Required)), active: !/^(لا|no|0|false)$/i.test(str_(r.Active)), order: Number(r.Order) || 0 };
  }).sort(function (a, b) { return a.order - b.order; });
  out.driverLink = !!settingValue_('DriverToken');
  return out;
}
function saveSettingKeys_(user, vals) {
  vals = vals || {};
  const role = settingsRole_(user);
  const clean = {};
  Object.keys(vals).forEach(function (k) {
    const def = SETTING_KEYS_[k];
    if (!def || def.roles.indexOf(role) === -1) throw new Error('ERR_FORBIDDEN');
    let v = str_(vals[k]);
    if (def.kind === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error('ERR_BAD_EMAIL');
    if (def.kind === 'url' && v && !/^https:\/\/[^\s]+$/.test(v)) throw new Error('ERR_BAD_URL');
    if (def.kind === 'date' && v && v !== 'off' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('ERR_BAD_DATE:' + k);
    if (def.kind === 'int' && v !== '') { const n = Number(v); if (!(Math.floor(n) === n && n >= def.min && n <= def.max)) throw new Error('ERR_RULE_RANGE:' + k); }
    if (def.kind === 'yesno') v = /^(لا|no|false|0)$/i.test(v) ? 'لا' : 'نعم';
    if (def.kind === 'lab' && v && !getLabs_().some(function (l) { return l.name === v; })) throw new Error('ERR_BAD_LAB');
    clean[k] = def.kind === 'date' && v && v !== 'off' ? "'" + v : v;
  });
  withLock_(function () {
    const t = freshTable_('Settings');
    const changes = [];
    Object.keys(clean).forEach(function (k) {
      const row = t.rows.filter(function (r) { return str_(r.Key) === k; })[0];
      if (row) { if (settingValue_(k) !== str_(clean[k]).replace(/^'/, '')) { setCells_(t, row, { Value: clean[k] }); changes.push(k); } }
      else if (clean[k] !== '') { append_('Settings', { Key: k, Value: clean[k], Notes: SETTING_KEYS_[k].note }); changes.push(k); }
    });
    if (changes.length) logAction_('', 'تعديل الإعدادات: ' + changes.map(function (k) { return k + '=' + str_(clean[k]).replace(/^'/, ''); }).join('، '), user.name);
  });
  resetMemo_();
  return getSettingsAdmin_(user);
}
/** هل العيادة مستخدمة (طلبات/أطباء/مستخدمون/عهدة)؟ — لا تُحذف ولا يتغير اسمها */
function clinicInUse_(name) {
  if (requestRows_().some(function (r) { return str_(r.Clinic) === name; })) return true;
  if (read_('Assets').rows.some(function (r) { return str_(r.Clinic) === name; })) return true;
  const inList = function (v) { return str_(v).split(/[,،]/).map(function (x) { return x.trim(); }).indexOf(name) !== -1; };
  return read_('Doctors').rows.some(function (r) { return inList(r.Clinic); }) || read_('Users').rows.some(function (r) { return inList(r.Clinic); });
}
/** إضافة/تعديل عيادة. orig = { name, branch } للتعديل */
function saveClinic_(user, orig, c) {
  c = c || {}; orig = orig || null;
  const name = clean_(c.name, 120), branch = clean_(c.branch, 60), type = clean_(c.type, 60);
  if (!name || !branch) throw new Error('ERR_REQUIRED');
  withLock_(function () {
    const t = freshTable_('Clinics');
    const same = function (r, n, b) { return str_(r.ClinicName) === n && str_(r.Branch) === b; };
    if (t.rows.some(function (r) { return same(r, name, branch) && !(orig && same(r, orig.name, orig.branch)); })) throw new Error('ERR_CLINIC_EXISTS');
    if (!orig) { append_('Clinics', { ClinicName: name, Branch: branch, Type: type }); logAction_('', 'إضافة عيادة: ' + name + ' — ' + branch, user.name); return; }
    const row = t.rows.filter(function (r) { return same(r, orig.name, orig.branch); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (name !== orig.name && clinicInUse_(orig.name)) throw new Error('ERR_CLINIC_IN_USE');
    setCells_(t, row, { ClinicName: name, Branch: branch, Type: type });
    logAction_('', 'تعديل عيادة: ' + orig.name + ' — ' + orig.branch + ' ← ' + name + ' — ' + branch + (type ? ' (' + type + ')' : ''), user.name);
  });
  resetMemo_();
  return getSettingsAdmin_(user).clinics;
}
function deleteClinic_(user, name, branch) {
  name = str_(name); branch = str_(branch);
  withLock_(function () {
    const t = freshTable_('Clinics');
    const row = t.rows.filter(function (r) { return str_(r.ClinicName) === name && str_(r.Branch) === branch; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    // نفس الاسم في فرع آخر يبقى؛ آخر نسخة من عيادة مستخدمة لا تُحذف
    const others = t.rows.filter(function (r) { return str_(r.ClinicName) === name && r !== row; }).length;
    if (!others && clinicInUse_(name)) throw new Error('ERR_CLINIC_IN_USE');
    deleteRow_(t, row);
    logAction_('', 'حذف عيادة: ' + name + ' — ' + branch, user.name);
  });
  resetMemo_();
  return getSettingsAdmin_(user).clinics;
}
/** إضافة/تعديل معمل. الإيقاف بدل الحذف (Active = لا) حتى تبقى الحالات القديمة صحيحة */
function saveLab_(user, orig, l) {
  l = l || {}; orig = str_(orig);
  const name = clean_(l.name, 80);
  if (!name) throw new Error('ERR_REQUIRED');
  const email = str_(l.email);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ERR_BAD_EMAIL');
  const days = l.turnaround === '' || l.turnaround === null || l.turnaround === undefined ? '' : Number(l.turnaround);
  if (days !== '' && !(Math.floor(days) === days && days >= 1 && days <= 120)) throw new Error('ERR_RULE_RANGE:turnaround');
  const obj = { LabName: name, Type: l.type === 'خارجي' ? 'خارجي' : 'داخلي', Email: email, Phone: clean_(l.phone, 30), Active: l.active === false ? 'لا' : 'نعم', TurnaroundDays: days };
  withLock_(function () {
    const t = tableWithCols_('Labs');
    if (t.rows.some(function (r) { return str_(r.LabName) === name && str_(r.LabName) !== orig; })) throw new Error('ERR_LAB_EXISTS');
    if (!orig) { append_('Labs', obj); logAction_('', 'إضافة معمل: ' + name, user.name); return; }
    const row = t.rows.filter(function (r) { return str_(r.LabName) === orig; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    if (name !== orig && read_('LabItems').rows.some(function (r) { return str_(r.Lab) === orig; })) throw new Error('ERR_LAB_IN_USE');
    setCells_(t, row, obj);
    logAction_('', 'تعديل معمل: ' + orig + (name !== orig ? ' ← ' + name : '') + ' · ' + obj.Type + ' · نشط: ' + obj.Active, user.name);
  });
  resetMemo_();
  return getSettingsAdmin_(user).labs;
}
/** قائمة أنواع الأعمال أو المواد كاملة (تحل محل القائمة الحالية) */
function saveLabList_(user, kind, values) {
  const sheet = kind === 'workTypes' ? 'LabWorkTypes' : kind === 'materials' ? 'LabMaterials' : '';
  if (!sheet) throw new Error('ERR_BAD_LIST');
  const col = sheet === 'LabWorkTypes' ? 'WorkType' : 'Material';
  const seen = {};
  const list = (values || []).map(function (v) { return clean_(v, 80); }).filter(function (v) { const k = v.toLowerCase(); if (!v || seen[k]) return false; seen[k] = true; return true; });
  if (!list.length) throw new Error('ERR_REQUIRED');
  withLock_(function () {
    const t = freshTable_(sheet);
    t.rows.slice().sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { sheet_(sheet).deleteRow(r._row); });
    markDirty_(sheet);
    appendMany_(sheet, list.map(function (v) { const o = {}; o[col] = v; return o; }));
    logAction_('', 'تعديل قائمة ' + (sheet === 'LabWorkTypes' ? 'أنواع الأعمال' : 'المواد') + ': ' + list.join('، '), user.name);
  });
  resetMemo_();
  return kind === 'workTypes' ? getLabWorkTypes_() : getLabMaterials_();
}
/** سؤال استبيان: تعديل أو إضافة (qid فارغ = جديد). التعديل يطبَّق من الدورة التالية */
function saveSurveyQuestion_(user, qid, q) {
  q = q || {}; qid = str_(qid);
  const text = clean_(q.question, 300);
  if (!text) throw new Error('ERR_REQUIRED');
  const type = ['stars', 'nps', 'text'].indexOf(str_(q.type)) !== -1 ? str_(q.type) : 'stars';
  const obj = { Question: text, QuestionEn: clean_(q.questionEn, 300), Type: type, Section: clean_(q.section, 60),
    Required: q.required === false ? 'لا' : 'نعم', Active: q.active === false ? 'لا' : 'نعم' };
  withLock_(function () {
    const t = freshTable_('SurveyQuestions');
    if (!qid) {
      let n = 0;
      t.rows.forEach(function (r) { const m = /^Q(\d+)$/.exec(str_(r.QID)); if (m) n = Math.max(n, Number(m[1])); });
      const order = t.rows.reduce(function (a, r) { return Math.max(a, Number(r.Order) || 0); }, 0) + 1;
      append_('SurveyQuestions', Object.assign({ QID: 'Q' + (n + 1), Order: order }, obj));
      logAction_('', 'سؤال استبيان جديد: ' + text, user.name);
      return;
    }
    const row = t.rows.filter(function (r) { return str_(r.QID) === qid; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    setCells_(t, row, obj);
    logAction_('', 'تعديل سؤال الاستبيان ' + qid + ': ' + text + (obj.Active === 'لا' ? ' (موقوف)' : ''), user.name);
  });
  resetMemo_();
  return getSettingsAdmin_(user).questions;
}
/** رابط «الشحنات» للسواق: رمز جديد يُبطل الرابط القديم فوراً */
function rotateDriverToken_(user) {
  withLock_(function () {
    const t = freshTable_('Settings');
    const row = t.rows.filter(function (r) { return str_(r.Key) === 'DriverToken'; })[0];
    const tk = newToken_();
    if (row) setCells_(t, row, { Value: tk });
    else append_('Settings', { Key: 'DriverToken', Value: tk, Notes: 'رمز رابط الشحنات (السواق) — غيّره لإبطال الرابط القديم' });
    logAction_('', 'تغيير رابط السواق (الرابط القديم لم يعد يعمل)', user.name);
  });
  resetMemo_();
  return { ok: true };
}

/** المعيار: عدد الأداة المطلوب دائماً في العيادة (التموين/الأدمن) */
function setClinicStandard_(user, clinic, item, qty) {
  clinic = str_(clinic); item = str_(item);
  qty = Math.floor(Number(qty));
  if (!getClinics_().some(function (c) { return c.name === clinic; })) throw new Error('ERR_BAD_CLINIC');
  if (!assetCatalog_()[item]) throw new Error('ERR_NOT_ASSET');
  if (!(qty >= 0 && qty <= 1000)) throw new Error('ERR_BAD_QTY');
  withLock_(function () {
    const t = read_('ClinicStandards');
    const row = t.rows.filter(function (r) { return str_(r.Clinic) === clinic && str_(r.Item) === item; })[0];
    if (row) setMany_(t, [{ row: row, obj: { StandardQty: qty, UpdatedBy: user.name, UpdatedAt: new Date() } }]);
    else append_('ClinicStandards', { Clinic: clinic, Item: item, StandardQty: qty, UpdatedBy: user.name, UpdatedAt: new Date() });
    logAction_('', 'معيار عهدة: ' + clinic + ' — ' + item + ' = ' + qty, user.name);
  });
  return getClinicAssets_(user, { clinic: clinic })[0];
}

/**
 * صرف عهدة لعيادة (التموين). payload = { clinic, item, qty, serials:[...], cost, notes, ticketId (بديل لبلاغ) }
 * الأداة ذات الرقم التسلسلي: سطر لكل قطعة (5 هاندبيس = 5 أرقام)، والرقم لا يتكرر لنفس الأداة وهي نشطة.
 */
function issueAssets_(user, payload) {
  payload = payload || {};
  const clinic = str_(payload.clinic), item = str_(payload.item);
  const c = getClinics_().filter(function (x) { return x.name === clinic; })[0];
  if (!c) throw new Error('ERR_BAD_CLINIC');
  const cat = assetCatalog_()[item];
  if (!cat) throw new Error('ERR_NOT_ASSET');
  const serials = (payload.serials || []).map(function (x) { return clean_(x, 60); }).filter(String);
  let qty = Math.floor(Number(payload.qty));
  if (cat.serialized) {
    if (!serials.length) throw new Error('ERR_SERIAL_REQUIRED');
    if (serials.some(function (x, i) { return serials.indexOf(x) !== i; })) throw new Error('ERR_SERIAL_DUP');
    qty = serials.length;
  } else if (!(qty >= 1 && qty <= 500)) throw new Error('ERR_BAD_QTY');
  const costIn = payload.cost === undefined || payload.cost === '' || payload.cost === null ? null : num_(payload.cost);
  if (costIn !== null && !(costIn >= 0 && costIn <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE');
  const unitCost = costIn !== null ? round2_(costIn) : (cat.price || 0);
  const ticketId = str_(payload.ticketId);
  // الصرف على طبيب (اختياري): تُحسب قيمة العهدة عليه في تقريره
  const doctor = str_(payload.doctor);
  if (doctor && !allDoctors_().some(function (d) { return d.name === doctor; })) throw new Error('ERR_BAD_DOCTOR');
  const ids = withLock_(function () {
    if (cat.serialized) {
      const active = {};
      read_('Assets').rows.forEach(function (r) {
        if (str_(r.Item) === item && str_(r.Serial) && [AS_ST.DAMAGED, AS_ST.LOST].indexOf(str_(r.Status)) === -1) active[str_(r.Serial).toLowerCase()] = str_(r.Clinic) || '—';
      });
      // الرقم المسجل مسبقاً: مع العيادة اللي القطعة مسجلة عليها الآن (للتصحيح أو النقل من «تعديل العهدة»)
      const taken = serials.filter(function (x) { return active[x.toLowerCase()]; });
      if (taken.length) throw new Error('ERR_SERIAL_EXISTS:' + taken.map(function (x) { return x + ' ← ' + active[x.toLowerCase()]; }).join('، '));
    }
    let tk = null;
    if (ticketId) {
      tk = read_('AssetTickets').rows.filter(function (r) { return str_(r.TicketID) === ticketId; })[0];
      if (!tk || [TK_ST.DAMAGED, TK_ST.LOST].indexOf(str_(tk.Status)) === -1 || str_(tk.ReplacementAssetID)) throw new Error('ERR_BAD_TRANSITION');
    }
    const now = new Date();
    const n = cat.serialized ? serials.length : 1;
    const out = [], recs = [];
    for (let i = 0; i < n; i++) {
      const id = reserveId_('AST-', function (prefix) { return maxSeq_(freshTable_('Assets').rows, 'AssetID', prefix); }).id;
      recs.push({ AssetID: id, Item: item, Serial: cat.serialized ? serials[i] : '', Clinic: clinic, Branch: c.branch, Qty: cat.serialized ? 1 : qty,
        Status: AS_ST.IN, IssuedAt: now, IssuedBy: user.name, Cost: unitCost, Notes: clean_(payload.notes, 300) + (ticketId ? (payload.notes ? ' · ' : '') + 'بديل للبلاغ ' + ticketId : ''),
        UpdatedAt: now, UpdatedBy: user.name, Doctor: doctor });
      out.push(id);
    }
    appendMany_('Assets', recs); // كتابة واحدة لكل القطع بدل سطر لكل قطعة (أسرع بكثير على الشيت)
    if (tk) setMany_(read_('AssetTickets'), [{ row: read_('AssetTickets').rows.filter(function (r) { return str_(r.TicketID) === ticketId; })[0], obj: { ReplacementAssetID: out.join(','), UpdatedBy: user.name } }]);
    logAction_(ticketId, 'صرف عهدة: ' + item + ' × ' + (cat.serialized ? serials.length + ' (' + serials.join('، ') + ')' : qty) + ' → ' + clinic + (doctor ? ' (على ' + doctor + ')' : ''), user.name);
    return out;
  });
  return { ids: ids, clinic: getClinicAssets_(user, { clinic: clinic })[0] };
}

function assetRow_(t, id) {
  const row = t.rows.filter(function (r) { return str_(r.AssetID) === id; })[0];
  if (!row) throw new Error('ERR_NOT_FOUND');
  return row;
}
function hasOpenAssetTicket_(id) {
  return read_('AssetTickets').rows.some(function (r) { return str_(r.AssetID) === id && TK_OPEN.indexOf(str_(r.Status) || TK_ST.NEW) !== -1; });
}

/** تصحيح عهدة مصروفة (التموين): الرقم التسلسلي أو الكمية، العيادة، التكلفة، الملاحظات. data = { serial, qty, clinic, cost, notes } */
function updateAsset_(user, id, data) {
  id = str_(id); data = data || {};
  const res = withLock_(function () {
    const t = data.doctor !== undefined ? tableWithCols_('Assets') : read_('Assets');
    const row = assetRow_(t, id);
    const a = mapAsset_(row);
    const cat = assetCatalog_()[a.item] || { serialized: !!a.serial };
    const upd = { UpdatedAt: new Date(), UpdatedBy: user.name };
    const changes = [];
    if (cat.serialized && data.serial !== undefined) {
      const s = clean_(data.serial, 60);
      if (!s) throw new Error('ERR_SERIAL_REQUIRED');
      if (s !== a.serial) {
        const taken = t.rows.some(function (r) {
          return str_(r.AssetID) !== id && str_(r.Item) === a.item && str_(r.Serial).toLowerCase() === s.toLowerCase() &&
            [AS_ST.DAMAGED, AS_ST.LOST].indexOf(str_(r.Status)) === -1;
        });
        if (taken) throw new Error('ERR_SERIAL_EXISTS:' + s);
        upd.Serial = s; changes.push('الرقم ' + a.serial + ' ← ' + s);
      }
    }
    if (!cat.serialized && data.qty !== undefined) {
      const q = Math.floor(Number(data.qty));
      if (!(q >= 1 && q <= 500)) throw new Error('ERR_BAD_QTY');
      if (q !== a.qty) { upd.Qty = q; changes.push('الكمية ' + a.qty + ' ← ' + q); }
    }
    if (data.clinic !== undefined && str_(data.clinic) !== a.clinic) {
      const c = getClinics_().filter(function (x) { return x.name === str_(data.clinic); })[0];
      if (!c) throw new Error('ERR_BAD_CLINIC');
      if (hasOpenAssetTicket_(id)) throw new Error('ERR_ASSET_OPEN_TICKET');
      upd.Clinic = c.name; upd.Branch = c.branch; changes.push('العيادة ' + a.clinic + ' ← ' + c.name);
    }
    if (data.cost !== undefined && data.cost !== '' && data.cost !== null) {
      const cost = num_(data.cost);
      if (!(cost >= 0 && cost <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE');
      if (round2_(cost) !== a.cost) { upd.Cost = round2_(cost); changes.push('التكلفة ' + a.cost + ' ← ' + round2_(cost)); }
    }
    if (data.notes !== undefined && clean_(data.notes, 300) !== a.notes) { upd.Notes = clean_(data.notes, 300); changes.push('الملاحظات'); }
    if (data.doctor !== undefined && str_(data.doctor) !== a.doctor) {
      const d = str_(data.doctor);
      if (d && !allDoctors_().some(function (x) { return x.name === d; })) throw new Error('ERR_BAD_DOCTOR');
      upd.Doctor = d; changes.push('الطبيب ' + (a.doctor || 'العيادة') + ' ← ' + (d || 'العيادة'));
    }
    if (changes.length) {
      setCells_(t, row, upd);
      logAction_(a.ticket, 'تعديل عهدة ' + id + ' (' + a.item + ' · ' + a.clinic + '): ' + changes.join('، '), user.name);
    }
    return { from: a.clinic, to: upd.Clinic || a.clinic };
  });
  const out = { clinics: [] };
  [res.from, res.to].filter(function (c, i, arr) { return arr.indexOf(c) === i; }).forEach(function (c) {
    const x = getClinicAssets_(user, { clinic: c })[0]; if (x) out.clinics.push(x);
  });
  return out;
}

/** حذف عهدة صُرفت بالغلط (التموين). لا تُحذف وعليها بلاغ مفتوح */
function deleteAsset_(user, id) {
  id = str_(id);
  const clinic = withLock_(function () {
    const t = read_('Assets');
    const row = assetRow_(t, id);
    const a = mapAsset_(row);
    if (hasOpenAssetTicket_(id)) throw new Error('ERR_ASSET_OPEN_TICKET');
    deleteRow_(t, row);
    logAction_(a.ticket, 'حذف عهدة ' + id + ': ' + a.item + (a.serial ? ' #' + a.serial : ' × ' + a.qty) + ' — ' + a.clinic, user.name);
    return a.clinic;
  });
  return { clinics: [getClinicAssets_(user, { clinic: clinic })[0]].filter(Boolean) };
}

function mapTicket_(r) {
  return { id: str_(r.TicketID), date: r.Date, assetId: str_(r.AssetID), item: str_(r.Item), serial: str_(r.Serial), clinic: str_(r.Clinic), branch: str_(r.Branch),
    nurse: str_(r.Nurse), problem: str_(r.Problem), description: str_(r.Description), photo: str_(r.Photo), status: str_(r.Status) || TK_ST.NEW,
    receivedAt: r.ReceivedAt, receivedBy: str_(r.ReceivedBy), inspectPhoto: str_(r.InspectPhoto), inspectNote: str_(r.InspectNote),
    decision: str_(r.Decision), decidedAt: r.DecidedAt, repairVendor: str_(r.RepairVendor), repairCost: price_(r.RepairCost) || 0,
    lossValue: price_(r.LossValue) || 0, returnedAt: r.ReturnedAt, replacement: str_(r.ReplacementAssetID), closedAt: r.ClosedAt,
    open: TK_OPEN.indexOf(str_(r.Status) || TK_ST.NEW) !== -1 };
}
/** بلاغ العهدة: الممرضة بلاغها فقط، الطبيب بلاغات عياداته، والتموين والجودة والتنفيذية والأدمن الكل */
function canSeeTicket_(user, tk) {
  if (SCOPE_BRANCH_ && !inScope_(tk.branch)) return false;
  if (user.screen === 'nurse') return tk.nurse === user.name;
  if (user.screen === 'doctor') return assetClinicsFor_(user).indexOf(tk.clinic) !== -1;
  return true;
}
function getAssetTickets_(user, opts) {
  opts = opts || {};
  return read_('AssetTickets').rows.filter(function (r) { return str_(r.TicketID); }).map(mapTicket_)
    .filter(function (tk) {
      if (!canSeeTicket_(user, tk)) return false;
      if (opts.open && !tk.open) return false;
      return opts.archive || tk.open || (Date.now() - toMs_(tk.closedAt || tk.date)) < ARCHIVE_DAYS * 864e5;
    }).sort(function (a, b) { return toMs_(b.date) - toMs_(a.date); });
}
function getAssetTicket_(user, id) {
  const r = read_('AssetTickets').rows.filter(function (x) { return str_(x.TicketID) === str_(id); })[0];
  if (!r) throw new Error('ERR_NOT_FOUND');
  const tk = mapTicket_(r);
  if (!canSeeTicket_(user, tk)) throw new Error('ERR_FORBIDDEN');
  // سجل القطعة: كل بلاغاتها السابقة (مفيد للأرقام التسلسلية كثيرة الأعطال)
  tk.history = read_('AssetTickets').rows.filter(function (x) { return str_(x.AssetID) === tk.assetId && str_(x.TicketID) !== tk.id; }).map(mapTicket_);
  return tk;
}

/** بلاغ أداة من الممرضة: payload = { assetId, problem, description, photo (dataUrl — إلزامية للخربانة), clientKey } */
function reportAsset_(user, payload) {
  payload = payload || {};
  const problem = str_(payload.problem);
  if (ASSET_PROBLEMS.indexOf(problem) === -1) throw new Error('ERR_BAD_PROBLEM');
  const desc = clean_(payload.description, 1000);
  if (problem === 'خربانة' && !payload.photo) throw new Error('ERR_PHOTO_REQUIRED');
  if ((problem === 'أخرى' || problem === 'كفاءتها متدنية') && !desc) throw new Error('ERR_REQUIRED');
  const clientKey = /^[A-Za-z0-9-]{8,64}$/.test(str_(payload.clientKey)) ? str_(payload.clientKey) : '';
  const allowed = assetClinicsFor_(user);
  if (clientKey) {
    const same = freshTable_('AssetTickets').rows.filter(function (r) { return str_(r.ClientKey) === clientKey && str_(r.Nurse) === user.name; })[0];
    if (same) return { duplicate: true, id: str_(same.TicketID) };
  }
  // بلاغ بدون قطعة مسجلة (العهدة لم تُجرد بعد): العيادة + الأداة (+ الرقم التسلسلي) — تُسجَّل القطعة تلقائياً مع البلاغ
  const assetId = str_(payload.assetId) || resolveReportAsset_(user, payload, allowed);
  const res = withLock_(function () {
    const t = read_('Assets');
    const row = t.rows.filter(function (r) { return str_(r.AssetID) === assetId; })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const a = mapAsset_(row);
    if (allowed.indexOf(a.clinic) === -1) throw new Error('ERR_FORBIDDEN');
    if (a.status !== AS_ST.IN) throw new Error('ERR_ASSET_BUSY');
    const now = new Date();
    const id = reserveId_('TKT-', function (prefix) { return maxSeq_(freshTable_('AssetTickets').rows, 'TicketID', prefix); }).id;
    let target = assetId;
    if (a.qty > 1) {
      // أداة بدون رقم تسلسلي وبكمية: قطعة واحدة تُفصل وتُرسل، والباقي يبقى في العيادة
      setMany_(t, [{ row: row, obj: { Qty: a.qty - 1, UpdatedAt: now, UpdatedBy: user.name } }]);
      target = reserveId_('AST-', function (prefix) { return maxSeq_(freshTable_('Assets').rows, 'AssetID', prefix); }).id;
      append_('Assets', { AssetID: target, Item: a.item, Serial: '', Clinic: a.clinic, Branch: a.branch, Qty: 1, Status: AS_ST.REPORTED, IssuedAt: row.IssuedAt,
        IssuedBy: str_(row.IssuedBy), Cost: a.cost, TicketID: id, Notes: 'مفصولة من ' + assetId, UpdatedAt: now, UpdatedBy: user.name });
    } else {
      setMany_(t, [{ row: row, obj: { Status: AS_ST.REPORTED, TicketID: id, UpdatedAt: now, UpdatedBy: user.name } }]);
    }
    append_('AssetTickets', { TicketID: id, Date: now, AssetID: target, Item: a.item, Serial: a.serial, Clinic: a.clinic, Branch: a.branch,
      Nurse: user.name, Problem: problem, Description: desc, Photo: '', Status: TK_ST.NEW, ClientKey: clientKey });
    return { id: id, asset: a, target: target };
  });
  let photoUrl = '';
  if (payload.photo) { try { photoUrl = saveLabPhoto_(res.id + '-report', payload.photo); } catch (e) { if (problem === 'خربانة') throw e; } }
  const a = res.asset;
  if (photoUrl) { const tt = freshTable_('AssetTickets'), tr = tt.rows.filter(function (r) { return str_(r.TicketID) === res.id; })[0]; if (tr) setMany_(tt, [{ row: tr, obj: { Photo: photoUrl } }]); }
  logAction_(res.id, 'بلاغ أداة: ' + a.item + (a.serial ? ' #' + a.serial : '') + ' — ' + problem, user.name);
  issueCopy_({ Source: NI_SRC_.ASSET, SourceID: res.id, RequestID: '', Author: user.name, Role: user.role, Clinic: a.clinic, Branch: a.branch,
    Type: problem + ' — ' + a.item + (a.serial ? ' #' + a.serial : ''), Message: desc || problem });
  nk_('asset'); notifyRole_('procurement', '🔧 بلاغ أداة - ' + res.id + ' — ' + a.item, 'العيادة: ' + a.clinic + (a.branch ? ' (' + a.branch + ')' : '') +
    '\nالأداة: ' + a.item + (a.serial ? '\nالرقم التسلسلي: ' + a.serial : '') + '\nالمشكلة: ' + problem + (desc ? '\nالوصف: ' + desc : '') +
    '\nالممرضة: ' + user.name + '\n\nيرجى استلام الأداة وتحديث حالتها من داخل النظام.');
  return { duplicate: false, id: res.id };
}

function resolveReportAsset_(user, payload, allowed) {
  const clinic = str_(payload.clinic), item = str_(payload.item), serial = clean_(payload.serial, 60);
  const c = getClinics_().filter(function (x) { return x.name === clinic; })[0];
  if (!c) throw new Error('ERR_BAD_CLINIC');
  if (allowed.indexOf(clinic) === -1) throw new Error('ERR_FORBIDDEN');
  const cat = assetCatalog_()[item];
  if (!cat) throw new Error('ERR_NOT_ASSET');
  return withLock_(function () {
    const rows = read_('Assets').rows.map(mapAsset_).filter(function (a) { return a.id && a.item === item && a.clinic === clinic && a.status === AS_ST.IN; });
    const hit = serial ? rows.filter(function (a) { return a.serial.toLowerCase() === serial.toLowerCase(); })[0]
      : rows.filter(function (a) { return !a.serial; })[0];
    if (hit) return hit.id;
    if (serial && read_('Assets').rows.some(function (r) {
      return str_(r.Item) === item && str_(r.Serial).toLowerCase() === serial.toLowerCase() && [AS_ST.DAMAGED, AS_ST.LOST].indexOf(str_(r.Status)) === -1;
    })) throw new Error('ERR_SERIAL_EXISTS:' + serial); // الرقم مسجّل في عيادة أخرى أو عليه بلاغ مفتوح
    const id = reserveId_('AST-', function (prefix) { return maxSeq_(freshTable_('Assets').rows, 'AssetID', prefix); }).id;
    const now = new Date();
    append_('Assets', { AssetID: id, Item: item, Serial: serial, Clinic: clinic, Branch: c.branch, Qty: 1, Status: AS_ST.IN, IssuedAt: now,
      IssuedBy: user.name, Cost: cat.price || 0, Notes: 'سُجّلت تلقائياً مع بلاغ', UpdatedAt: now, UpdatedBy: user.name });
    logAction_('', 'تسجيل قطعة عهدة تلقائياً مع بلاغ: ' + item + (serial ? ' #' + serial : '') + ' — ' + clinic, user.name);
    return id;
  });
}

/**
 * استبدال فوري: العيادة تأخذ قطعة الآن (من الاحتياطي الجاهز أو قطعة جديدة برقمها) وتصير عهدتها الأساسية،
 * والقطعة المُبلَّغ عنها تنتقل للمخزون الاحتياطي «قيد الصيانة» — تُصلح فتصير احتياطياً جاهزاً، أو تتلف فتخرج.
 * عدد العيادة يبقى مطابقاً للمعيار، والبلاغ يُغلق للعيادة ويبقى مرتبطاً بالقطعتين.
 */
function swapAssetTicket_(user, id, data) {
  data = data || {};
  const spareId = str_(data.spareId), serial = clean_(data.serial, 80), vendor = clean_(data.vendor, 120), note = clean_(data.note, 500);
  const out = withLock_(function () {
    const tt = read_('AssetTickets');
    const tk = tt.rows.filter(function (r) { return str_(r.TicketID) === str_(id); })[0];
    if (!tk) throw new Error('ERR_NOT_FOUND');
    if ([TK_ST.RECEIVED, TK_ST.REPAIR].indexOf(str_(tk.Status)) === -1) throw new Error('ERR_BAD_TRANSITION');
    const item = str_(tk.Item), cat = assetCatalog_()[item] || {};
    const at = read_('Assets');
    const orig = at.rows.filter(function (r) { return str_(r.AssetID) === str_(tk.AssetID); })[0];
    if (!orig) throw new Error('ERR_NOT_FOUND');
    const now = new Date(), clinic = str_(tk.Clinic), branch = str_(tk.Branch) || str_(orig.Branch);
    let newId;
    if (spareId) {
      const sp = at.rows.filter(function (r) { return str_(r.AssetID) === spareId; })[0];
      if (!sp || str_(sp.Clinic) !== SPARE_POOL_ || str_(sp.Status) !== AS_ST.SPARE || str_(sp.Item) !== item) throw new Error('ERR_SPARE_NOT_READY');
      newId = spareId;
      setMany_(at, [{ row: sp, obj: { Clinic: clinic, Branch: branch, Qty: 1, Status: AS_ST.IN, TicketID: '', Doctor: str_(orig.Doctor), Notes: [str_(sp.Notes), 'بديل فوري للبلاغ ' + id].filter(String).join(' — '), UpdatedAt: now, UpdatedBy: user.name } }]);
    } else {
      if (cat.serialized && !serial) throw new Error('ERR_SERIAL_REQUIRED:' + item);
      if (serial && at.rows.some(function (r) { return str_(r.Item) === item && str_(r.Serial).toLowerCase() === serial.toLowerCase() && [AS_ST.DAMAGED, AS_ST.LOST].indexOf(str_(r.Status)) === -1; })) throw new Error('ERR_SERIAL_EXISTS:' + serial);
      newId = reserveId_('AST-', function (prefix) { return maxSeq_(freshTable_('Assets').rows, 'AssetID', prefix); }).id;
      append_('Assets', { AssetID: newId, Item: item, Serial: serial, Clinic: clinic, Branch: branch, Qty: 1, Status: AS_ST.IN, IssuedAt: now, IssuedBy: user.name,
        Cost: cat.price || 0, Doctor: str_(orig.Doctor), Notes: 'بديل فوري للبلاغ ' + id, UpdatedAt: now, UpdatedBy: user.name });
    }
    setMany_(read_('Assets'), [{ row: read_('Assets').rows.filter(function (r) { return str_(r.AssetID) === str_(tk.AssetID); })[0],
      obj: { Clinic: SPARE_POOL_, Status: AS_ST.REPAIR, Doctor: '', Notes: [str_(orig.Notes), 'استُبدلت من ' + clinic + ' (البلاغ ' + id + ')'].filter(String).join(' — '), UpdatedAt: now, UpdatedBy: user.name } }]);
    setMany_(tt, [{ row: tk, obj: { Status: TK_ST.SWAPPED, Decision: 'استبدال فوري', DecidedAt: now, ClosedAt: now, ReplacementAssetID: newId,
      RepairVendor: vendor || str_(tk.RepairVendor), InspectNote: [str_(tk.InspectNote), note].filter(String).join(' · '), UpdatedBy: user.name } }]);
    issueSync_(str_(id), TK_ST.SWAPPED, note, user.name);
    logAction_(str_(id), 'عهدة — استبدال فوري: ' + item + ' لـ ' + clinic + ' (' + (spareId ? 'من الاحتياطي ' : 'قطعة جديدة ') + newId + ') · الأصلية للمخزون الاحتياطي قيد الصيانة', user.name);
    return { nurse: str_(tk.Nurse), item: item, newId: newId };
  });
  nk_('asset'); notifyUser_(out.nurse, 'تم استبدال الأداة فوراً - ' + id, 'الأداة: ' + out.item + '\nصُرفت لعيادتك قطعة بديلة (' + out.newId + ') بدل المُبلَّغ عنها.');
  return getAssetTicket_(user, id);
}

/** المخزون الاحتياطي: قيد الصيانة + جاهز، مع البلاغ المرتبط */
function getSparePool_(user) {
  const tks = {};
  read_('AssetTickets').rows.forEach(function (r) { if (str_(r.TicketID)) tks[str_(r.TicketID)] = r; });
  const list = read_('Assets').rows.map(mapAsset_).filter(function (a) { return a.id && a.clinic === SPARE_POOL_ && [AS_ST.REPAIR, AS_ST.SPARE].indexOf(a.status) !== -1; })
    .map(function (a) { const tk = tks[a.ticket]; return Object.assign(a, { from: tk ? str_(tk.Clinic) : '', vendor: tk ? str_(tk.RepairVendor) : '' }); });
  return { repair: list.filter(function (a) { return a.status === AS_ST.REPAIR; }), ready: list.filter(function (a) { return a.status === AS_ST.SPARE; }), items: Object.keys(assetCatalog_()) };
}
/** التموين: القطعة في الاحتياطي تصلّحت (جاهزة + التكلفة) أو تلفت (تخرج + الخسارة)، أو إضافة قطعة احتياطية */
function sparePoolAction_(user, payload) {
  payload = payload || {};
  const action = str_(payload.action), now = new Date();
  const money = function (v) { if (v === undefined || v === null || v === '') return null; const n = num_(v); if (!(n >= 0 && n <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE'); return round2_(n); };
  withLock_(function () {
    const at = read_('Assets');
    if (action === 'add') {
      const item = str_(payload.item), cat = assetCatalog_()[item];
      if (!cat) throw new Error('ERR_NOT_ASSET');
      const serial = clean_(payload.serial, 80);
      if (cat.serialized && !serial) throw new Error('ERR_SERIAL_REQUIRED:' + item);
      if (serial && at.rows.some(function (r) { return str_(r.Item) === item && str_(r.Serial).toLowerCase() === serial.toLowerCase() && [AS_ST.DAMAGED, AS_ST.LOST].indexOf(str_(r.Status)) === -1; })) throw new Error('ERR_SERIAL_EXISTS:' + serial);
      const id = reserveId_('AST-', function (prefix) { return maxSeq_(freshTable_('Assets').rows, 'AssetID', prefix); }).id;
      append_('Assets', { AssetID: id, Item: item, Serial: serial, Clinic: SPARE_POOL_, Branch: '', Qty: 1, Status: AS_ST.SPARE, IssuedAt: now, IssuedBy: user.name,
        Cost: money(payload.cost) !== null ? money(payload.cost) : cat.price || 0, Notes: 'احتياطي', UpdatedAt: now, UpdatedBy: user.name });
      logAction_('', 'إضافة قطعة للمخزون الاحتياطي: ' + item + (serial ? ' #' + serial : ''), user.name);
      return;
    }
    const row = at.rows.filter(function (r) { return str_(r.AssetID) === str_(payload.assetId); })[0];
    if (!row || str_(row.Clinic) !== SPARE_POOL_) throw new Error('ERR_NOT_FOUND');
    if (action !== 'ready' && action !== 'damaged') throw new Error('ERR_BAD_ACTION');
    if (str_(row.Status) !== AS_ST.REPAIR) throw new Error('ERR_BAD_TRANSITION');
    const cost = money(payload.cost), loss = money(payload.loss), note = clean_(payload.note, 300);
    setMany_(at, [{ row: row, obj: { Status: action === 'ready' ? AS_ST.SPARE : AS_ST.DAMAGED, Notes: [str_(row.Notes), note].filter(String).join(' — '), UpdatedAt: now, UpdatedBy: user.name } }]);
    // التكلفة/الخسارة تُسجّل على البلاغ الأصلي — تظهر في المؤشرات وللمالية
    const tt = read_('AssetTickets'), tk = tt.rows.filter(function (r) { return str_(r.TicketID) === str_(row.TicketID); })[0];
    if (tk) {
      const o = { UpdatedBy: user.name };
      if (action === 'ready') { if (cost !== null) o.RepairCost = cost; o.ReturnedAt = now; if (payload.vendor) o.RepairVendor = clean_(payload.vendor, 120); }
      else o.LossValue = loss !== null ? loss : price_(row.Cost) || 0;
      setMany_(tt, [{ row: tk, obj: o }]);
    }
    logAction_(str_(row.TicketID), 'المخزون الاحتياطي — ' + (action === 'ready' ? 'تصلّحت وصارت احتياطياً جاهزاً' : 'تالفة') + ': ' + str_(row.Item) + (str_(row.Serial) ? ' #' + str_(row.Serial) : '') + (cost !== null ? ' · تكلفة ' + cost : ''), user.name);
  });
  return getSparePool_(user);
}

/**
 * التموين يحدّث البلاغ: action =
 *  receive (استلام + صورة الحالة إلزامية + ملاحظة) · repair (قابلة للتصليح: الجهة + التكلفة) ·
 *  return (رجعت للعيادة بعد التصليح: التكلفة النهائية) · damaged (تالفة: قيمة الخسارة) · lost (مفقودة) · note (صورة/ملاحظة إضافية)
 */
function updateAssetTicket_(user, id, action, data) {
  data = data || {};
  action = str_(action);
  const flow = {
    receive: [TK_ST.NEW], repair: [TK_ST.RECEIVED], 'return': [TK_ST.REPAIR],
    damaged: [TK_ST.RECEIVED, TK_ST.REPAIR], lost: [TK_ST.NEW, TK_ST.RECEIVED], note: TK_OPEN
  };
  if (action === 'swap') return swapAssetTicket_(user, id, data);
  if (!flow[action]) throw new Error('ERR_BAD_ACTION');
  if (action === 'receive' && !data.photo) throw new Error('ERR_PHOTO_REQUIRED');
  const money = function (v) {
    if (v === undefined || v === null || v === '') return null;
    const n = num_(v); if (!(n >= 0 && n <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE'); return round2_(n);
  };
  const cost = money(data.cost), loss = money(data.loss);
  let photoUrl = '';
  if (data.photo) photoUrl = saveLabPhoto_(str_(id) + '-' + action + '-' + Date.now(), data.photo);
  const note = clean_(data.note, 500);
  const out = withLock_(function () {
    const t = read_('AssetTickets');
    const row = t.rows.filter(function (r) { return str_(r.TicketID) === str_(id); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const st = str_(row.Status) || TK_ST.NEW;
    if (flow[action].indexOf(st) === -1) throw new Error('ERR_BAD_TRANSITION');
    const now = new Date();
    const o = { UpdatedBy: user.name };
    let assetStatus = null;
    if (photoUrl) o.InspectPhoto = [str_(row.InspectPhoto), photoUrl].filter(String).join(' ');
    if (note) o.InspectNote = [str_(row.InspectNote), note].filter(String).join(' · ');
    if (action === 'receive') { o.Status = TK_ST.RECEIVED; o.ReceivedAt = now; o.ReceivedBy = user.name; assetStatus = AS_ST.SENT; } // الآن فقط خرجت من العيادة
    if (action === 'repair') {
      o.Status = TK_ST.REPAIR; o.Decision = 'قابلة للتصليح'; o.DecidedAt = now; o.RepairVendor = clean_(data.vendor, 120);
      if (cost !== null) o.RepairCost = cost;
      assetStatus = AS_ST.REPAIR;
    }
    if (action === 'return') {
      o.Status = TK_ST.RETURNED; o.ReturnedAt = now; o.ClosedAt = now;
      if (cost !== null) o.RepairCost = cost;
      assetStatus = AS_ST.IN;
    }
    if (action === 'damaged' || action === 'lost') {
      const asset = read_('Assets').rows.filter(function (r) { return str_(r.AssetID) === str_(row.AssetID); })[0];
      const cat = assetCatalog_()[str_(row.Item)] || {};
      o.Status = action === 'damaged' ? TK_ST.DAMAGED : TK_ST.LOST;
      o.Decision = action === 'damaged' ? 'تالفة' : 'مفقودة'; o.DecidedAt = now; o.ClosedAt = now;
      o.LossValue = loss !== null ? loss : (asset && price_(asset.Cost)) || cat.price || 0;
      assetStatus = action === 'damaged' ? AS_ST.DAMAGED : AS_ST.LOST;
    }
    setMany_(t, [{ row: row, obj: o }]);
    if (o.Status && o.Status !== st) issueSync_(str_(id), o.Status, clean_(data.note, 300), user.name);
    if (assetStatus) {
      const at = read_('Assets');
      const ar = at.rows.filter(function (r) { return str_(r.AssetID) === str_(row.AssetID); })[0];
      if (ar) setMany_(at, [{ row: ar, obj: { Status: assetStatus, TicketID: assetStatus === AS_ST.IN ? '' : str_(id), UpdatedAt: now, UpdatedBy: user.name } }]);
    }
    logAction_(str_(id), 'عهدة — ' + { receive: 'استلام الأداة', repair: 'قابلة للتصليح', 'return': 'رجعت للعيادة', damaged: 'تالفة', lost: 'مفقودة', note: 'ملاحظة/صورة' }[action] +
      (cost !== null ? ' · تكلفة ' + cost : '') + (o.LossValue !== undefined ? ' · خسارة ' + o.LossValue : ''), user.name);
    return { nurse: str_(row.Nurse), item: str_(row.Item), serial: str_(row.Serial), status: o.Status };
  });
  if (out.status && action !== 'note') {
    nk_('asset'); notifyUser_(out.nurse, 'تحديث بلاغ الأداة ' + id + ': ' + out.status, 'الأداة: ' + out.item + (out.serial ? ' #' + out.serial : '') + '\nالحالة: ' + out.status + (note ? '\nملاحظة: ' + note : ''));
  }
  return getAssetTicket_(user, id);
}

/** المالية (أو التموين) تعدّل تكلفة التصليح / قيمة الخسارة */
function setAssetTicketCost_(user, id, data) {
  data = data || {};
  const money = function (v) { const n = num_(v); if (!(n >= 0 && n <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE'); return round2_(n); };
  withLock_(function () {
    const t = read_('AssetTickets');
    const row = t.rows.filter(function (r) { return str_(r.TicketID) === str_(id); })[0];
    if (!row) throw new Error('ERR_NOT_FOUND');
    const o = { UpdatedBy: user.name };
    if (data.repairCost !== undefined && data.repairCost !== '') o.RepairCost = money(data.repairCost);
    if (data.lossValue !== undefined && data.lossValue !== '') o.LossValue = money(data.lossValue);
    if (Object.keys(o).length < 2) throw new Error('ERR_REQUIRED');
    setMany_(t, [{ row: row, obj: o }]);
    logAction_(str_(id), 'تعديل تكلفة العهدة' + (o.RepairCost !== undefined ? ' · تصليح ' + o.RepairCost : '') + (o.LossValue !== undefined ? ' · خسارة ' + o.LossValue : ''), user.name);
  });
  return getAssetTicket_(user, id);
}

/** بحث بالرقم التسلسلي أو رقم الأصل: القطعة وكل بلاغاتها */
function findAsset_(user, q) {
  q = str_(q).toLowerCase();
  if (q.length < 2) return [];
  const tickets = read_('AssetTickets').rows.map(mapTicket_);
  return read_('Assets').rows.map(mapAsset_).filter(function (a) { return a.id && (a.serial.toLowerCase() === q || a.id.toLowerCase() === q || a.serial.toLowerCase().indexOf(q) === 0); })
    .slice(0, 20).map(function (a) { a.tickets = tickets.filter(function (tk) { return tk.assetId === a.id; }); return a; });
}

/**
 * مؤشرات العهدة للإدارة والمالية: البلاغات والقرارات، تكلفة التصليح وقيمة التالف،
 * حسب العيادة والأداة والفرع، الأرقام التسلسلية المتكررة، والنقص عن المعيار الآن.
 */
function getAssetStats_(user, opts) {
  opts = opts || {};
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  const branch = SCOPE_BRANCH_ || str_(opts.branch);
  const inRange = function (d) { const ms = toMs_(d); return (!from || ms >= from.getTime()) && (!to || ms <= to.getTime()); };
  const tickets = read_('AssetTickets').rows.filter(function (r) { return str_(r.TicketID); }).map(mapTicket_)
    .filter(function (tk) { return inRange(tk.date) && (!branch || tk.branch === branch); });
  function bucket() { return { tickets: 0, open: 0, repaired: 0, swapped: 0, damaged: 0, lost: 0, repairCost: 0, lossValue: 0 }; }
  function add(b, tk) {
    b.tickets++;
    if (tk.open) b.open++;
    if (tk.status === TK_ST.RETURNED || tk.status === TK_ST.REPAIR) b.repaired++;
    if (tk.status === TK_ST.SWAPPED) b.swapped++;
    if (tk.status === TK_ST.DAMAGED) b.damaged++;
    if (tk.status === TK_ST.LOST) b.lost++;
    b.repairCost = round2_(b.repairCost + tk.repairCost);
    b.lossValue = round2_(b.lossValue + tk.lossValue);
  }
  const sum = bucket(), byClinic = {}, byItem = {}, byBranch = {}, bySerial = {}, problems = {}, byNurse = {}, combo = {};
  tickets.forEach(function (tk) {
    const ck = tk.clinic + ' · ' + tk.item;
    [sum, byClinic[tk.clinic] = byClinic[tk.clinic] || bucket(), byItem[tk.item] = byItem[tk.item] || bucket(), byBranch[tk.branch || '—'] = byBranch[tk.branch || '—'] || bucket(),
      byNurse[tk.nurse || '—'] = byNurse[tk.nurse || '—'] || Object.assign(bucket(), { clinics: {}, items: {} }), combo[ck] = combo[ck] || Object.assign(bucket(), { clinic: tk.clinic, item: tk.item, branch: tk.branch })]
      .forEach(function (b) { add(b, tk); });
    const nb = byNurse[tk.nurse || '—']; nb.clinics[tk.clinic] = 1; nb.items[tk.item] = (nb.items[tk.item] || 0) + 1;
    if (tk.serial) { const k = tk.item + ' #' + tk.serial; (bySerial[k] = bySerial[k] || { item: tk.item, serial: tk.serial, clinic: tk.clinic, count: 0, cost: 0 }); bySerial[k].count++; bySerial[k].cost = round2_(bySerial[k].cost + tk.repairCost + tk.lossValue); }
    problems[tk.problem] = (problems[tk.problem] || 0) + 1;
  });
  function list(m) { return Object.keys(m).map(function (k) { const b = m[k]; b.name = k; b.total = round2_(b.repairCost + b.lossValue); return b; }).sort(function (a, b) { return b.total - a.total || b.tickets - a.tickets; }); }
  const clinicsNow = getClinicAssets_(user, {}).filter(function (c) { return !branch || c.branch === branch; });
  const shortages = [];
  clinicsNow.forEach(function (c) { c.items.forEach(function (i) { if (i.shortage) shortages.push({ clinic: c.clinic, branch: c.branch, item: i.item, standard: i.standard, inClinic: i.inClinic, away: i.away, shortage: i.shortage }); }); });
  const assets = read_('Assets').rows.map(mapAsset_).filter(function (a) { return a.id && (!branch || a.branch === branch); });
  const activeValue = round2_(assets.filter(function (a) { return a.status !== AS_ST.DAMAGED && a.status !== AS_ST.LOST; }).reduce(function (x, a) { return x + a.cost * a.qty; }, 0));
  sum.total = round2_(sum.repairCost + sum.lossValue);
  return {
    from: from, to: to, generatedAt: new Date(), summary: Object.assign(sum, { units: assets.filter(function (a) { return a.status !== AS_ST.DAMAGED && a.status !== AS_ST.LOST; }).reduce(function (x, a) { return x + a.qty; }, 0), activeValue: activeValue, shortageUnits: shortages.reduce(function (x, s) { return x + s.shortage; }, 0) }),
    byClinic: list(byClinic), byItem: list(byItem), byBranch: list(byBranch),
    // من يبلّغ أكثر (وعن أي أداة) وأكثر عيادة × أداة تكراراً — لمعالجة السبب (استخدام، تعقيم، جودة الأداة)
    byNurse: list(byNurse).map(function (b) { const it = Object.keys(b.items).sort(function (x, y) { return b.items[y] - b.items[x]; }); b.clinics = Object.keys(b.clinics); b.topItem = it[0] || ''; b.items = it; return b; }).sort(function (a, b) { return b.tickets - a.tickets || b.total - a.total; }),
    byClinicItem: list(combo).sort(function (a, b) { return b.tickets - a.tickets || b.total - a.total; }).slice(0, 20),
    serials: Object.keys(bySerial).map(function (k) { return bySerial[k]; }).filter(function (x) { return x.count > 1; }).sort(function (a, b) { return b.count - a.count || b.cost - a.cost; }).slice(0, 15),
    problems: Object.keys(problems).map(function (k) { return { problem: k, count: problems[k] }; }).sort(function (a, b) { return b.count - a.count; }),
    shortages: shortages.sort(function (a, b) { return b.shortage - a.shortage; }), tickets: tickets
  };
}

/* =====================================================================
 *  بلاغات الفرع والصيانة
 *  - يرفعها مدير الفرع لفرعه: النوع (صيانة / طلب للفرع)، الموقع بالضبط (المنطقة + العيادة + وصف المكان)،
 *    التصنيف، الأولوية، هل يوقف العمل، والصور (إلزامية للصيانة).
 *  - طلب للفرع يحتاج اعتماد الإدارة التنفيذية فقط إذا فُعّل من الإعدادات (MaintApproval = 1، الافتراضي لا).
 *  - دور «صيانة»: استلام ← قيد التنفيذ ← بانتظار قطع/مقاول ← تم الإصلاح (صورة بعد + التكلفة وجهة التنفيذ).
 *  - مدير الفرع يؤكد الإصلاح فيُغلق، أو يرفضه فيرجع «قيد التنفيذ» مع السبب.
 *  - مهلة لكل أولوية (MaintSla بالساعات) ← «متأخر». التكلفة تظهر للمالية والإدارة (صلاحية maint).
 * ===================================================================== */
const MT_ST = { PENDING: 'بانتظار الاعتماد', REJECTED: 'مرفوض', NEW: 'جديد', RECEIVED: 'استُلم', WORK: 'قيد التنفيذ', WAIT: 'بانتظار قطع أو مقاول', FIXED: 'تم الإصلاح', CLOSED: 'مغلق' };
const MT_KINDS_ = ['صيانة', 'طلب للفرع'];
const MT_PRIORITIES_ = ['عاجل', 'مهم', 'عادي'];
const MT_SLA_DEFAULT_ = { 'عاجل': 4, 'مهم': 24, 'عادي': 72 };
const MT_AREAS_DEFAULT_ = ['عيادة', 'الاستقبال', 'صالة الانتظار', 'دورات المياه', 'التعقيم', 'المستودع', 'الممرات', 'المدخل والواجهة', 'المواقف', 'السطح', 'غرفة الكهرباء', 'المطبخ', 'أخرى'];
const MT_CATS_DEFAULT_ = ['كهرباء', 'سباكة', 'تكييف', 'أجهزة طبية', 'أبواب وأقفال', 'أثاث', 'نظافة وتعقيم', 'شبكة وكاميرات', 'دهان وأرضيات', 'أخرى'];
const MT_REQ_CATS_DEFAULT_ = ['جهاز', 'أثاث', 'خدمة', 'قرطاسية ومطبوعات', 'أخرى'];
function mtList_(key, def) {
  const v = str_(getSetting_(key, ''));
  const l = v ? v.split(/[,،\n]/).map(str_).filter(String) : [];
  return l.length ? l : def;
}
function mtCfg_() {
  if (MEMO_.mtCfg) return MEMO_.mtCfg;
  let sla = {};
  try { sla = JSON.parse(str_(getSetting_('MaintSla', '')) || '{}') || {}; } catch (e) { sla = {}; }
  const out = { sla: {} };
  MT_PRIORITIES_.forEach(function (p) { const n = Number(sla[p]); out.sla[p] = n > 0 && n <= 2000 ? n : MT_SLA_DEFAULT_[p]; });
  out.approval = Number(getSetting_('MaintApproval', 0)) === 1;
  out.areas = mtList_('MaintAreas', MT_AREAS_DEFAULT_);
  out.cats = mtList_('MaintCategories', MT_CATS_DEFAULT_);
  out.reqCats = mtList_('MaintRequestCategories', MT_REQ_CATS_DEFAULT_);
  return (MEMO_.mtCfg = out);
}
/** من يرى ماذا: مدير الفرع فرعه، الصيانة كل الفروع (بعد الاعتماد)، والإدارة بصلاحية maint كل شيء (التنفيذي/المالية… حسب نطاق الفرع) */
function mtRole_(user) {
  if (user.screen === 'maintenance') return 'maint';
  if (user.screen === 'admin') return 'mgmt';
  if (user.screen === 'branch') return 'branch';
  if (user.perms && user.perms.indexOf('maint') !== -1) return 'mgmt';
  return '';
}
function mtCanApprove_(user) { return user.screen === 'executive' || user.screen === 'admin'; }
function mapMt_(r, cfg, now) {
  const created = toMs_(r.CreatedAt), open = [MT_ST.CLOSED, MT_ST.REJECTED].indexOf(str_(r.Status)) === -1;
  const sla = cfg.sla[str_(r.Priority)] || MT_SLA_DEFAULT_['عادي'];
  const doneAt = toMs_(r.FixedAt) || toMs_(r.ConfirmedAt);
  const startMs = toMs_(r.ApprovedAt) || created;
  const hrs = startMs ? ((doneAt || now) - startMs) / 36e5 : 0;
  let hist = [];
  try { hist = JSON.parse(str_(r.History) || '[]') || []; } catch (e) { hist = []; }
  return {
    id: str_(r.TicketID), kind: str_(r.Kind), branch: str_(r.Branch), area: str_(r.Area), clinic: str_(r.Clinic), spot: str_(r.Spot),
    category: str_(r.Category), priority: str_(r.Priority), stops: str_(r.Stops) === 'نعم', description: str_(r.Description),
    photos: str_(r.Photos).split(/\s*\n\s*/).filter(String), status: str_(r.Status), createdAt: r.CreatedAt, createdBy: str_(r.CreatedBy),
    approvedAt: r.ApprovedAt, approvedBy: str_(r.ApprovedBy), rejectNote: str_(r.RejectNote), receivedAt: r.ReceivedAt, receivedBy: str_(r.ReceivedBy),
    startedAt: r.StartedAt, waitNote: str_(r.WaitNote), fixedAt: r.FixedAt, fixedBy: str_(r.FixedBy), fixNote: str_(r.FixNote), fixPhoto: str_(r.FixPhoto),
    vendor: str_(r.Vendor), cost: num_(r.Cost) || 0, costType: str_(r.CostType), confirmedAt: r.ConfirmedAt, confirmedBy: str_(r.ConfirmedBy),
    item: str_(r.Item), qty: Number(r.Qty) || 0,
    reopenCount: Number(r.ReopenCount) || 0, history: hist, open: open, sla: sla, hours: round1_(hrs),
    late: open && str_(r.Status) !== MT_ST.PENDING && str_(r.Status) !== MT_ST.FIXED && hrs > sla
  };
}
function mtVisible_(user, t) {
  const role = mtRole_(user);
  if (role === 'branch') return t.branch === userBranch_(user);
  if (role === 'maint') return t.status !== MT_ST.PENDING && t.status !== MT_ST.REJECTED;
  if (role === 'mgmt') return inScope_(t.branch);
  return false;
}
/* =====================================================================
 *  مهام قسم الصيانة والتشغيل — بديل شيت «المهام» (نفس الحالات والأعمدة التي يعرفها القسم)
 *  الحالة: مخطط / جارٍ / متوقف (بسبب) / مكتمل · نسبة الإنجاز · البدء والاكتمال تلقائياً · سجل لكل تعديل
 *  خاصة بين الإدارة التنفيذية والصيانة: الصيانة تضيف وتنفّذ، والتنفيذي والأدمن يسجّلون مهاماً للصيانة ويتابعون الكل
 *  القيمة: تُتاح للمالية بزر «إتاحة القيمة للمالية» (التنفيذي/الأدمن) فترى المالية تلك المهام فقط للمراجعة · مدير الفرع والجودة لا يرونها
 *  الاستيراد من الشيت: إضافة أو تحديث بنفس المعرف (لا تكرار) + نقل سجل التعديلات
 * ===================================================================== */
const MTK_ST = { PLAN: 'مخطط', WORK: 'جارٍ', STOP: 'متوقف', DONE: 'مكتمل' };
const MTK_STATUSES_ = [MTK_ST.PLAN, MTK_ST.WORK, MTK_ST.STOP, MTK_ST.DONE];
// تصنيف تلقائي من العنوان (يمكن تعديله يدوياً)
const MTK_CAT_RULES_ = [
  ['السلامة والحريق', /حريق|إطفاء|اطفاء|طفاي|إنذار|انذار|السلامة|طوارئ للممرضة|طارئة/],
  ['تكييف', /مكيف|تكييف|فريون|تبريد|مبرد/], ['المصعد', /مصعد|مصاعد|اصانصير|أسانسير|اسانسير/],
  ['أجهزة طبية', /كرسي ?[٠-٩0-9]|غاز|جهاز|كراسي أسنان|كرسي أسنان|كرسي عيادة|كرسي vip|كراسي عيادة|كراسي ?[٠-٩0-9]|صبانة كراسي|سكشن|لايت|أشعة|اشعة|أجهزة طبية|اجهزة طبية|اجهزة الجلدية|سرير الجلدية|أكسجين|اكسجين|سنسور|تعقيم|اوتوكلاف|متابعة صيانة كراسي/i],
  ['سباكة ومياه', /مياه|ماء|سباك|تسريب|صرف|دورة|حمام|خزان|سخان|مغسل|مغاسل|مطابخ|مطبخ/],
  ['كهرباء وإنارة', /كهرب|انقطاع|نور|إنارة|انارة|إضاءة|اضاءة|ثريا|لمبة|افياش|فيش|طاقة|تايمر/],
  ['سكن التمريض', /سكن|غسالة|ممرضة/], ['الجودة وسباهي', /سباهي|لجنة|جودة|اعتماد|ملصقات/], ['مشتريات', /شراء|مشتريات|توريد/],
  ['أبواب وأقفال', /باب|ابواب|أبواب|قفل|زجاج/], ['أثاث ونظافة', /سجاد|كنب|ستارة|ستائر|أثاث|اثاث|مكتب|سرير|كراسي/],
  ['تقنية واتصالات', /شاشة|موبايل|جوال|كول سنتر|شبكة|كاميرا|طابعة|شرائح/],
  ['نقل وتجهيز', /نقل|تركيب|تجهيز|تأسيس|تعديل|تحويل|بناء|لوحات|لوحة|اكليريك|ارفف|رفوف|دهان|ترميم|نجارة|ترتيب|حفل|توسعة|لصق/],
  ['صيانة العيادات', /صيانة عيادة|متابعة صيانة عيادة|مرور/],
  ['سيارات', /سيارة|انوفا/], ['اجتماعات ومتابعة إدارية', /اجتماع|جرد|بحث|موقع/]
];
function mtkCategory_(title) {
  const t = str_(title);
  for (let i = 0; i < MTK_CAT_RULES_.length; i++) if (MTK_CAT_RULES_[i][1].test(t)) return MTK_CAT_RULES_[i][0];
  return 'أخرى';
}
function mtkStatus_(v) {
  v = str_(v);
  if (/مكتمل|منجز|done|complete/i.test(v)) return MTK_ST.DONE;
  if (/متوقف|موقوف|stop|hold/i.test(v)) return MTK_ST.STOP;
  if (/مخطط|plan|جديد/i.test(v)) return MTK_ST.PLAN;
  return MTK_ST.WORK;
}
function mtkDate_(v) {
  if (v === '' || v === null || v === undefined) return '';
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? '' : d;
}
function mapMtk_(r, now) {
  const st = mtkStatus_(r.Status), start = toMs_(r.StartDate), done = toMs_(r.DoneDate), due = toMs_(r.DueDate), upd = toMs_(r.UpdatedAt);
  const end = st === MTK_ST.DONE && done ? done : now;
  return { id: str_(r.TaskID), title: str_(r.Title), branch: str_(r.Branch), category: str_(r.Category) || mtkCategory_(r.Title), location: str_(r.Location),
    priority: str_(r.Priority), status: st, progress: Math.max(0, Math.min(100, Math.round(num_(r.Progress) || (st === MTK_ST.DONE ? 100 : 0)))),
    cost: price_(r.Cost) || 0, costShared: isYes_(r.CostShared), costNote: str_(r.CostNote), source: str_(r.Source) || 'الصيانة',
    notes: str_(r.Notes), stopReason: str_(r.StopReason), start: r.StartDate || '', done: r.DoneDate || '', due: r.DueDate || '', ticket: str_(r.TicketID),
    createdAt: r.CreatedAt || '', createdBy: str_(r.CreatedBy), updatedAt: r.UpdatedAt || '', updatedBy: str_(r.UpdatedBy),
    days: start ? Math.max(0, Math.round((end - start) / 864e5)) : null,
    overdue: st !== MTK_ST.DONE && !!due && due < now,
    stale: st === MTK_ST.WORK && !!upd && now - upd > 14 * 864e5 }; // جارٍ بلا تحديث أسبوعين
}
function mtkRole_(user) {
  if (user.screen === 'maintenance') return 'maint';
  if (user.screen === 'admin' || user.screen === 'executive') return 'exec';
  if (user.screen === 'finance') return 'finance';
  return '';
}
function mtkVisible_(user, t) {
  const role = mtkRole_(user);
  if (role === 'maint') return true;
  if (role === 'exec') return inScope_(t.branch) || !t.branch;
  if (role === 'finance') return t.costShared && (inScope_(t.branch) || !t.branch);
  return false;
}
function getMaintTasks_(user) {
  if (!mtkRole_(user)) throw new Error('ERR_FORBIDDEN');
  const now = Date.now();
  const list = read_('MaintTasks').rows.filter(function (r) { return str_(r.TaskID) && str_(r.Title); }).map(function (r) { return mapMtk_(r, now); })
    .filter(function (t) { return mtkVisible_(user, t); })
    .sort(function (a, b) { return (a.status === MTK_ST.DONE) - (b.status === MTK_ST.DONE) || toMs_(b.updatedAt || b.start) - toMs_(a.updatedAt || a.start); });
  const role = mtkRole_(user);
  return { tasks: list, role: role, canEdit: role === 'maint' || role === 'exec', canShare: role === 'maint' || role === 'exec', canImport: user.screen === 'admin', statuses: MTK_STATUSES_,
    categories: MTK_CAT_RULES_.map(function (x) { return x[0]; }).concat(['أخرى']), branches: getBranches_(), priorities: MT_PRIORITIES_ };
}
function getMaintTaskLog_(user, id) {
  id = str_(id);
  const row = read_('MaintTasks').rows.filter(function (r) { return str_(r.TaskID) === id; })[0];
  if (!row || !mtkVisible_(user, mapMtk_(row, Date.now()))) throw new Error('ERR_NOT_FOUND');
  return read_('MaintTaskLog').rows.filter(function (r) { return str_(r.TaskID) === id; })
    .map(function (r) { return { at: r.Timestamp, action: str_(r.Action), details: str_(r.Details), note: str_(r.Note), by: str_(r.User) }; })
    .sort(function (a, b) { return toMs_(b.at) - toMs_(a.at); });
}
function saveMaintTask_(user, p) {
  p = p || {};
  const role = mtkRole_(user);
  if (role !== 'maint' && role !== 'exec') throw new Error('ERR_FORBIDDEN');
  const title = clean_(p.title, 200), branch = str_(p.branch);
  if (!title) throw new Error('ERR_REQUIRED');
  if (!branch || getBranches_().indexOf(branch) === -1) throw new Error('ERR_BRANCH_REQUIRED');
  let status = MTK_STATUSES_.indexOf(str_(p.status)) !== -1 ? str_(p.status) : MTK_ST.WORK;
  let progress = Math.max(0, Math.min(100, Math.round(Number(p.progress) || 0)));
  if (status === MTK_ST.DONE) progress = 100; else if (progress === 100) status = MTK_ST.DONE;
  const stopReason = clean_(p.stopReason, 300);
  if (status === MTK_ST.STOP && !stopReason) throw new Error('ERR_REASON_REQUIRED');
  const now = new Date();
  const obj = { Title: title, Branch: branch, Category: clean_(p.category, 60) || mtkCategory_(title), Location: clean_(p.location, 120),
    Priority: MT_PRIORITIES_.indexOf(str_(p.priority)) !== -1 ? str_(p.priority) : '', Status: status, Progress: progress, Notes: clean_(p.notes, 2000),
    StopReason: status === MTK_ST.STOP ? stopReason : '', DueDate: mtkDate_(p.due), UpdatedAt: now, UpdatedBy: user.name };
  if (p.cost !== undefined && p.cost !== '') { const c = price_(p.cost); if (isNaN(c) || c < 0 || c > PRICE_MAX) throw new Error('ERR_BAD_PRICE'); obj.Cost = c; }
  else if (p.cost === '') obj.Cost = '';
  if (p.costShared !== undefined) obj.CostShared = p.costShared ? 'نعم' : ''; // «تستوجب مالية»: الصيانة أو التنفيذي — تظهر للمالية والأدمن
  if (p.costNote !== undefined) obj.CostNote = clean_(p.costNote, 300);
  if (obj.CostShared && !(Number(obj.Cost !== undefined ? obj.Cost : 0) > 0) && !(p.id)) throw new Error('ERR_MTK_COST_REQUIRED');
  let notifyNew = false;
  let res;
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('MaintTasks');
    const id = str_(p.id);
    const row = id ? t.rows.filter(function (r) { return str_(r.TaskID) === id; })[0] : null;
    if (id && !row) throw new Error('ERR_NOT_FOUND');
    if (row) {
      const before = mapMtk_(row, now.getTime()), ch = [];
      if (obj.Cost !== undefined && before.cost !== (Number(obj.Cost) || 0)) ch.push('القيمة: ' + before.cost + ' → ' + (Number(obj.Cost) || 0));
      if (obj.CostShared !== undefined && before.costShared !== !!obj.CostShared) ch.push(obj.CostShared ? 'تستوجب مالية — أُحيلت للمالية' : 'أُلغيت الإحالة للمالية');
      if (obj.CostShared && !(Number(obj.Cost !== undefined ? obj.Cost : before.cost) > 0)) throw new Error('ERR_MTK_COST_REQUIRED');
      if (before.status !== status) ch.push('الحالة: ' + before.status + ' → ' + status);
      if (before.progress !== progress) ch.push('الإنجاز: ' + before.progress + '% → ' + progress + '%');
      if (before.title !== title) ch.push('العنوان');
      if (before.branch !== branch) ch.push('الفرع: ' + before.branch + ' → ' + branch);
      if (before.notes !== obj.Notes) ch.push('الوصف');
      if (status === MTK_ST.STOP && before.stopReason !== stopReason) ch.push('سبب التوقف: ' + stopReason);
      obj.StartDate = row.StartDate || (status !== MTK_ST.PLAN ? now : '');
      if (status === MTK_ST.DONE) obj.DoneDate = row.DoneDate && before.status === MTK_ST.DONE ? row.DoneDate : now; else obj.DoneDate = '';
      setMany_(t, [{ row: row, obj: obj }]);
      append_('MaintTaskLog', { Timestamp: now, TaskID: id, Action: 'تعديل', Title: title, Branch: branch, Details: ch.join(' | ') || 'تعديل عام', Note: clean_(p.note, 300), User: user.name });
      res = id;
    } else {
      const nid = 't_' + now.getTime() + Math.floor(Math.random() * 1000);
      obj.TaskID = nid; obj.CreatedAt = now; obj.CreatedBy = user.name; obj.Source = role === 'exec' ? 'الإدارة التنفيذية' : 'الصيانة';
      notifyNew = role === 'exec';
      obj.StartDate = status === MTK_ST.PLAN ? '' : now; obj.DoneDate = status === MTK_ST.DONE ? now : '';
      append_('MaintTasks', obj);
      append_('MaintTaskLog', { Timestamp: now, TaskID: nid, Action: 'إضافة', Title: title, Branch: branch, Details: 'تم إضافة المهمة — الحالة: ' + status, Note: '', User: user.name });
      res = nid;
    }
  });
  if (notifyNew) { nk_('maint_new'); notifyRole_('maintenance', '🛠 مهمة جديدة من الإدارة التنفيذية: ' + title + ' · ' + branch, mailMsg_({ order: ['ar', 'en'], id: '', step: -1,
    ar: { title: 'مهمة جديدة للصيانة', lead: title + ' — ' + branch, lines: [clean_(p.notes, 300) || ''], foot: 'افتح «الصيانة ← مهام القسم» لتنفيذها. رسالة آلية.' },
    en: { title: 'New task for maintenance', lead: title + ' — ' + branch, lines: [], foot: 'Open Maintenance → Department tasks. Automatic message.' } })); }
  return getMaintTasks_(user).tasks.filter(function (x) { return x.id === res; })[0];
}
/**
 * تحديث عدة مهام دفعة واحدة (الصيانة/التنفيذي): حالة ونسبة مشتركة + ملاحظة عامة، وملاحظة خاصة لكل مهمة (اختياري)
 * p = { status?, progress?, stopReason?, note?, notes: { taskId: 'ملاحظة' } }
 */
function bulkUpdateMaintTasks_(user, ids, p) {
  const role = mtkRole_(user);
  if (role !== 'maint' && role !== 'exec') throw new Error('ERR_FORBIDDEN');
  p = p || {};
  ids = (Array.isArray(ids) ? ids : []).map(str_).filter(String).slice(0, 300);
  if (!ids.length) throw new Error('ERR_NO_ITEMS');
  const status = MTK_STATUSES_.indexOf(str_(p.status)) !== -1 ? str_(p.status) : '';
  const hasPg = p.progress !== undefined && p.progress !== '' && p.progress !== null;
  const note = clean_(p.note, 300), notes = p.notes || {}, stopReason = clean_(p.stopReason, 300);
  if (!status && !hasPg && !note && !Object.keys(notes).some(function (k) { return str_(notes[k]); })) throw new Error('ERR_REQUIRED');
  if (status === MTK_ST.STOP && !stopReason && ids.some(function (id) { return !clean_(notes[id], 300); })) throw new Error('ERR_REASON_REQUIRED');
  const now = new Date(), done = [];
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('MaintTasks'), byId = {};
    t.rows.forEach(function (r) { byId[str_(r.TaskID)] = r; });
    const ups = [], logs = [];
    ids.forEach(function (id) {
      const row = byId[id]; if (!row) return;
      const before = mapMtk_(row, now.getTime());
      let st = status || before.status, pg = hasPg ? Math.max(0, Math.min(100, Math.round(Number(p.progress) || 0))) : before.progress;
      if (st === MTK_ST.DONE) pg = 100; else if (pg === 100) st = MTK_ST.DONE;
      const own = clean_(notes[id], 300), obj = { Status: st, Progress: pg, UpdatedAt: now, UpdatedBy: user.name }, ch = [];
      if (st !== before.status) ch.push('الحالة: ' + before.status + ' → ' + st);
      if (pg !== before.progress) ch.push('الإنجاز: ' + before.progress + '% → ' + pg + '%');
      if (st === MTK_ST.STOP) { obj.StopReason = stopReason || own; ch.push('سبب التوقف: ' + obj.StopReason); } else obj.StopReason = '';
      if (st !== MTK_ST.PLAN && !row.StartDate) obj.StartDate = now;
      obj.DoneDate = st === MTK_ST.DONE ? (before.status === MTK_ST.DONE && row.DoneDate ? row.DoneDate : now) : '';
      if (own || note) obj.Notes = (before.notes ? before.notes + '\n' : '') + '• ' + Utilities.formatDate(now, TZ, 'yyyy-MM-dd') + ': ' + [note, own].filter(String).join(' — ');
      ups.push({ row: row, obj: obj });
      logs.push({ Timestamp: now, TaskID: id, Action: 'تحديث جماعي', Title: before.title, Branch: before.branch, Details: ch.join(' | ') || 'ملاحظة', Note: [note, own].filter(String).join(' — '), User: user.name });
      done.push(id);
    });
    if (ups.length) setMany_(t, ups);
    if (logs.length) appendMany_('MaintTaskLog', logs);
  });
  const all = getMaintTasks_(user).tasks;
  return { updated: done.length, tasks: all.filter(function (x) { return done.indexOf(x.id) !== -1; }) };
}

/** استيراد من شيت القسم: tasks = صفوف «المهام» · log = صفوف «سجل_التعديلات» (التواريخ ISO من المتصفح) */
function importMaintTasks_(user, payload) {
  if (user.screen !== 'admin') throw new Error('ERR_FORBIDDEN');
  payload = payload || {};
  const tasks = (Array.isArray(payload.tasks) ? payload.tasks : []).slice(0, 3000), log = (Array.isArray(payload.log) ? payload.log : []).slice(0, 10000);
  if (!tasks.length) throw new Error('ERR_NO_ITEMS');
  const known = getBranches_(), unknown = {};
  const out = { added: 0, updated: 0, skipped: 0, log: 0, unknownBranches: [] };
  withLock_(function () {
    resetMemo_();
    const t = tableWithCols_('MaintTasks');
    const byId = {}; t.rows.forEach(function (r) { byId[str_(r.TaskID)] = r; });
    const now = new Date(), adds = [], ups = [];
    tasks.forEach(function (x) {
      const id = clean_(x.id, 60), title = clean_(x.title, 200);
      if (!title) { out.skipped++; return; }
      const branch = clean_(x.branch, 60);
      if (branch && known.indexOf(branch) === -1) unknown[branch] = (unknown[branch] || 0) + 1;
      const status = mtkStatus_(x.status);
      let progress = Math.max(0, Math.min(100, Math.round(Number(x.progress) || 0)));
      if (status === MTK_ST.DONE) progress = 100;
      const obj = { Title: title, Branch: branch, Status: status, Progress: progress, Notes: clean_(x.notes, 2000), StopReason: clean_(x.stopReason, 300),
        StartDate: mtkDate_(x.start), DoneDate: status === MTK_ST.DONE ? mtkDate_(x.done) || mtkDate_(x.updatedAt) || '' : '',
        UpdatedAt: mtkDate_(x.updatedAt) || now, UpdatedBy: clean_(x.updatedBy, 80) || user.name };
      const row = id && byId[id];
      if (row) { if (!str_(row.Category)) obj.Category = mtkCategory_(title); ups.push({ row: row, obj: obj }); out.updated++; }
      else {
        obj.TaskID = id || ('t_' + now.getTime() + '_' + adds.length); obj.Category = mtkCategory_(title);
        obj.CreatedAt = mtkDate_(x.createdAt) || obj.StartDate || now; obj.CreatedBy = clean_(x.createdBy, 80) || 'استيراد من الشيت';
        adds.push(obj); byId[obj.TaskID] = obj; out.added++;
      }
    });
    if (ups.length) setMany_(t, ups);
    if (adds.length) appendMany_('MaintTasks', adds);
    // السجل: بدون تكرار (نفس الوقت + المعرف + نوع العملية)
    const lt = tableWithCols_('MaintTaskLog'), seen = {};
    lt.rows.forEach(function (r) { seen[toMs_(r.Timestamp) + '|' + str_(r.TaskID) + '|' + str_(r.Action)] = true; });
    const la = [];
    log.forEach(function (x) {
      const at = mtkDate_(x.at), tid = clean_(x.taskId, 60), act = clean_(x.action, 40);
      if (!at || !tid) return;
      const k = at.getTime() + '|' + tid + '|' + act; if (seen[k]) return; seen[k] = true;
      la.push({ Timestamp: at, TaskID: tid, Action: act, Title: clean_(x.title, 200), Branch: clean_(x.branch, 60), Details: clean_(x.details, 500), Note: clean_(x.note, 300), User: clean_(x.user, 80) });
    });
    if (la.length) appendMany_('MaintTaskLog', la);
    out.log = la.length;
    append_('MaintTaskLog', { Timestamp: now, TaskID: '', Action: 'استيراد', Title: '', Branch: '', Details: 'استيراد من الشيت: ' + out.added + ' جديدة، ' + out.updated + ' محدّثة، ' + out.log + ' سطر سجل', Note: '', User: user.name });
  });
  out.unknownBranches = Object.keys(unknown).map(function (b) { return { branch: b, count: unknown[b] }; });
  return out;
}

function getMaintConfig_(user) {
  const cfg = mtCfg_(), role = mtRole_(user);
  if (!role) throw new Error('ERR_FORBIDDEN');
  const br = role === 'branch' ? userBranch_(user) : '';
  return { role: role, kinds: MT_KINDS_, priorities: MT_PRIORITIES_, sla: cfg.sla, approval: cfg.approval, areas: cfg.areas, cats: cfg.cats, reqCats: cfg.reqCats,
    branch: br, clinics: getClinics_().filter(function (c) { return !br || c.branch === br; }).map(function (c) { return { name: c.name, branch: c.branch }; }),
    devices: getCatalog_(true).filter(function (c) { return c.type === ITEM_TYPES_[3]; }).map(function (c) { return c.name; }),
    canApprove: mtCanApprove_(user), seeCost: role !== 'branch' || user.perms.indexOf('maint') !== -1, canSettings: user.screen === 'admin' || user.screen === 'executive' };
}
function getMaintTickets_(user, opts) {
  opts = opts || {};
  if (!mtRole_(user)) throw new Error('ERR_FORBIDDEN');
  const cfg = mtCfg_(), now = Date.now();
  const from = parseDay_(opts.from), to = parseDay_(opts.to, true);
  const list = read_('BranchTickets').rows.filter(function (r) { return str_(r.TicketID); }).map(function (r) { return mapMt_(r, cfg, now); })
    .filter(function (t) {
      if (!mtVisible_(user, t)) return false;
      const ms = toMs_(t.createdAt);
      return (!from || ms >= from.getTime()) && (!to || ms <= to.getTime()) || (opts.openToo && t.open);
    })
    .sort(function (a, b) { return (b.open - a.open) || (b.late - a.late) || toMs_(b.createdAt) - toMs_(a.createdAt); });
  // مدير الفرع بلا صلاحية maint لا يرى التكلفة
  if (mtRole_(user) === 'branch' && user.perms.indexOf('maint') === -1) list.forEach(function (t) { delete t.cost; delete t.vendor; delete t.costType; });
  return list;
}
function mtHist_(row, user, what) {
  let h = [];
  try { h = JSON.parse(str_(row.History) || '[]') || []; } catch (e) { h = []; }
  h.push({ at: new Date().toISOString(), by: user.name, what: what });
  return JSON.stringify(h.slice(-60));
}
function mtPhotos_(id, list, max) {
  return (Array.isArray(list) ? list : []).slice(0, max || 4).map(function (p, i) { return saveLabPhoto_(id + '-' + (i + 1), p); });
}
function createMaintTicket_(user, payload) {
  payload = payload || {};
  if (mtRole_(user) !== 'branch') throw new Error('ERR_FORBIDDEN');
  const cfg = mtCfg_(), branch = userBranch_(user);
  if (!branch) throw new Error('ERR_NO_BRANCH');
  const kind = str_(payload.kind) || MT_KINDS_[0];
  if (MT_KINDS_.indexOf(kind) === -1) throw new Error('ERR_REQUIRED');
  const area = clean_(payload.area, 60), cat = clean_(payload.category, 60), pr = str_(payload.priority) || 'عادي';
  if (!area || !cat) throw new Error('ERR_REQUIRED');
  if (MT_PRIORITIES_.indexOf(pr) === -1) throw new Error('ERR_REQUIRED');
  const desc = clean_(payload.description, 1000);
  if (!desc) throw new Error('ERR_REQUIRED');
  const clinic = clean_(payload.clinic, 80);
  if (clinic && !getClinics_().some(function (c) { return c.name === clinic && c.branch === branch; })) throw new Error('ERR_BAD_CLINIC');
  const photos = Array.isArray(payload.photos) ? payload.photos.filter(String) : [];
  if (kind === 'صيانة' && !photos.length) throw new Error('ERR_PHOTO_REQUIRED');
  const clientKey = clean_(payload.clientKey, 60);
  // طلب جهاز للفرع: اسم الجهاز (من الكتالوج أو جديد) والعدد
  const item = clean_(payload.item, 120), qty = item ? Math.floor(Number(payload.qty) || 1) : 0;
  if (item && !(qty >= 1 && qty <= 500)) throw new Error('ERR_BAD_QTY');
  const status = kind === 'طلب للفرع' && cfg.approval ? MT_ST.PENDING : MT_ST.NEW;
  let dupRow = null;
  const id = withLock_(function () {
    dupRow = recentSame_('BranchTickets', function (r) {
      return clientKey ? str_(r.ClientKey) === clientKey : str_(r.CreatedBy) === user.name && str_(r.Branch) === branch && str_(r.Area) === area && str_(r.Description) === desc && str_(r.Kind) === kind;
    }, 'CreatedAt');
    if (dupRow) return str_(dupRow.TicketID);
    const nid = reserveId_('MNT-', function (prefix) { return maxSeq_(freshTable_('BranchTickets').rows, 'TicketID', prefix); }).id;
    append_('BranchTickets', { TicketID: nid, Kind: kind, Branch: branch, Area: area, Clinic: clinic, Spot: clean_(payload.spot, 200), Category: cat, Priority: pr,
      Stops: payload.stops ? 'نعم' : 'لا', Description: desc, Photos: '', Status: status, Item: item, Qty: qty || '', CreatedAt: new Date(), CreatedBy: user.name, ReopenCount: 0,
      History: JSON.stringify([{ at: new Date().toISOString(), by: user.name, what: status }]), UpdatedAt: new Date(), UpdatedBy: user.name, ClientKey: clientKey });
    return nid;
  });
  if (dupRow) return mapMt_(dupRow, cfg, Date.now()); // نفس البلاغ أُرسل من قبل — لا نسخة ثانية
  if (photos.length) {
    const urls = mtPhotos_(id, photos, 4);
    const t = read_('BranchTickets'), row = t.rows.filter(function (r) { return str_(r.TicketID) === id; })[0];
    if (row) setMany_(t, [{ row: row, obj: { Photos: urls.join('\n') } }]);
  }
  logAction_(id, (kind === 'صيانة' ? 'بلاغ صيانة: ' : 'طلب للفرع: ') + cat + ' — ' + area + (clinic ? ' / ' + clinic : '') + ' (' + branch + ')', user.name);
  const where = area + (clinic ? ' — ' + clinic : '') + (payload.spot ? ' — ' + clean_(payload.spot, 200) : '');
  const subj = (pr === 'عاجل' ? '🚨 ' : '🛠 ') + (kind === 'صيانة' ? 'بلاغ صيانة' : 'طلب للفرع') + ' - ' + id + ' · ' + branch;
  const body = 'الفرع: ' + branch + '\nالموقع: ' + where + '\nالتصنيف: ' + cat + (item ? '\nالجهاز: ' + item + ' × ' + qty : '') + '\nالأولوية: ' + pr + (payload.stops ? '\n⛔ يوقف العمل' : '') + '\n\n' + desc + '\n\nرفعه: ' + user.name;
  nk_('maint_new');
  if (status === MT_ST.PENDING) { notifyRole_('executive', '⏳ بانتظار اعتمادك — ' + subj, body); }
  else notifyRole_('maintenance', subj, body);
  resetMemo_();
  return mapMt_(read_('BranchTickets').rows.filter(function (r) { return str_(r.TicketID) === id; })[0], cfg, Date.now());
}
/** الإجراءات: approve / reject (الإدارة) · receive / start / wait / fixed / cost (الصيانة) · confirm / reopen (مدير الفرع) · note (الكل) */
function updateMaintTicket_(user, id, action, data) {
  data = data || {};
  const role = mtRole_(user), cfg = mtCfg_();
  if (!role) throw new Error('ERR_FORBIDDEN');
  const t0 = read_('BranchTickets').rows.filter(function (r) { return str_(r.TicketID) === str_(id); })[0];
  if (!t0) throw new Error('ERR_NOT_FOUND');
  const cur = mapMt_(t0, cfg, Date.now());
  if (!mtVisible_(user, cur)) throw new Error('ERR_FORBIDDEN');
  const note = clean_(data.note, 500), now = new Date();
  const isMaint = role === 'maint' || user.screen === 'admin';
  const isOwner = role === 'branch' || user.screen === 'admin';
  let obj = null, what = '', notifyBranch = true, fixPhoto = '';
  const need = function (ok, from) { if (!ok) throw new Error('ERR_FORBIDDEN'); if (from && from.indexOf(cur.status) === -1) throw new Error('ERR_BAD_TRANSITION'); };
  const money = function (v) { if (v === undefined || v === null || v === '') return null; const n = num_(v); if (!(n >= 0 && n <= PRICE_MAX)) throw new Error('ERR_BAD_PRICE'); return round2_(n); };
  if (action === 'approve') { need(mtCanApprove_(user), [MT_ST.PENDING]); obj = { Status: MT_ST.NEW, ApprovedAt: now, ApprovedBy: user.name }; what = 'اعتمد'; }
  else if (action === 'reject') {
    need(mtCanApprove_(user), [MT_ST.PENDING]); if (!note) throw new Error('ERR_REASON_REQUIRED');
    obj = { Status: MT_ST.REJECTED, RejectNote: note }; what = 'رُفض: ' + note;
  }
  else if (action === 'receive') { need(isMaint, [MT_ST.NEW]); obj = { Status: MT_ST.RECEIVED, ReceivedAt: now, ReceivedBy: user.name }; what = MT_ST.RECEIVED; }
  else if (action === 'start') { need(isMaint, [MT_ST.NEW, MT_ST.RECEIVED, MT_ST.WAIT]); obj = { Status: MT_ST.WORK, StartedAt: t0.StartedAt || now, ReceivedAt: t0.ReceivedAt || now, ReceivedBy: str_(t0.ReceivedBy) || user.name }; what = MT_ST.WORK; }
  else if (action === 'wait') {
    need(isMaint, [MT_ST.RECEIVED, MT_ST.WORK]); if (!note) throw new Error('ERR_REASON_REQUIRED');
    obj = { Status: MT_ST.WAIT, WaitNote: note }; what = MT_ST.WAIT + ': ' + note;
  }
  else if (action === 'fixed') {
    need(isMaint, [MT_ST.RECEIVED, MT_ST.WORK, MT_ST.WAIT]);
    if (cur.kind === 'صيانة' && !data.photo) throw new Error('ERR_PHOTO_REQUIRED');
    const c = money(data.cost);
    obj = { Status: MT_ST.FIXED, FixedAt: now, FixedBy: user.name, FixNote: note, Vendor: clean_(data.vendor, 120), CostType: data.costType === 'مقاول' ? 'مقاول' : 'داخلي' };
    if (c !== null) obj.Cost = c;
    if (data.photo) fixPhoto = data.photo;
    what = MT_ST.FIXED + (note ? ': ' + note : '');
  }
  else if (action === 'cost') {
    need(isMaint || role === 'mgmt'); const c = money(data.cost); if (c === null) throw new Error('ERR_BAD_PRICE');
    obj = { Cost: c }; if (data.vendor !== undefined) obj.Vendor = clean_(data.vendor, 120); if (data.costType) obj.CostType = data.costType === 'مقاول' ? 'مقاول' : 'داخلي';
    what = 'التكلفة: ' + c; notifyBranch = false;
  }
  else if (action === 'confirm') { need(isOwner, [MT_ST.FIXED]); obj = { Status: MT_ST.CLOSED, ConfirmedAt: now, ConfirmedBy: user.name }; what = 'أكد الإصلاح وأُغلق'; notifyBranch = false; }
  else if (action === 'reopen') {
    need(isOwner, [MT_ST.FIXED]); if (!note) throw new Error('ERR_REASON_REQUIRED');
    obj = { Status: MT_ST.WORK, FixedAt: '', ReopenCount: cur.reopenCount + 1 }; what = 'لم يُصلح — أُعيد: ' + note; notifyBranch = false;
  }
  else if (action === 'note') { if (!note) throw new Error('ERR_REQUIRED'); obj = {}; what = 'ملاحظة: ' + note; notifyBranch = role !== 'branch'; }
  else throw new Error('ERR_BAD_TRANSITION');
  withLock_(function () {
    const t = freshTable_('BranchTickets'), row = t.rows.filter(function (r) { return str_(r.TicketID) === cur.id; })[0];
    if (!row || str_(row.Status) !== cur.status) throw new Error('ERR_CONFLICT');
    obj.History = mtHist_(row, user, what); obj.UpdatedAt = now; obj.UpdatedBy = user.name;
    setMany_(t, [{ row: row, obj: obj }]);
  });
  if (fixPhoto) {
    const url = saveLabPhoto_(cur.id + '-fix', fixPhoto);
    const t = read_('BranchTickets'), row = t.rows.filter(function (r) { return str_(r.TicketID) === cur.id; })[0];
    if (row) setMany_(t, [{ row: row, obj: { FixPhoto: url } }]);
  }
  logAction_(cur.id, 'بلاغ الفرع: ' + what, user.name);
  nk_('maint_update');
  const subj = '🛠 ' + cur.id + ' — ' + what.slice(0, 60);
  const body = cur.kind + ' · ' + cur.branch + ' · ' + cur.area + (cur.clinic ? ' — ' + cur.clinic : '') + '\n' + cur.description + '\n\n' + what + '\n— ' + user.name;
  if (notifyBranch) branchManagers_(cur.branch).forEach(function (n) { notifyUser_(n, subj, body); });
  if (action === 'approve') { nk_('maint_new'); notifyRole_('maintenance', '🛠 طلب للفرع معتمد - ' + cur.id + ' · ' + cur.branch, body); }
  if (action === 'reopen') notifyRole_('maintenance', '↩️ أعاد مدير الفرع البلاغ ' + cur.id + ' — لم يُصلح', body);
  resetMemo_();
  return mapMt_(read_('BranchTickets').rows.filter(function (r) { return str_(r.TicketID) === cur.id; })[0], cfg, Date.now());
}
/** مؤشرات الإدارة: المفتوح والمتأخر، متوسط زمن الإصلاح، التكلفة لكل فرع، حسب التصنيف، والأماكن المتكررة */
function getMaintStats_(user, opts) {
  const role = mtRole_(user);
  if (role !== 'mgmt' && role !== 'maint') throw new Error('ERR_FORBIDDEN');
  const list = getMaintTickets_(user, opts || {});
  const by = function (f) {
    const o = {};
    list.forEach(function (t) {
      const k = f(t) || '—', x = o[k] || (o[k] = { key: k, n: 0, open: 0, late: 0, cost: 0, hrs: [] });
      x.n++; if (t.open) x.open++; if (t.late) x.late++; x.cost = round2_(x.cost + (t.cost || 0));
      if (!t.open || t.status === MT_ST.FIXED) x.hrs.push(t.hours);
    });
    return Object.keys(o).map(function (k) { const x = o[k]; x.avgHours = x.hrs.length ? round1_(x.hrs.reduce(function (a, b) { return a + b; }, 0) / x.hrs.length) : null; delete x.hrs; return x; })
      .sort(function (a, b) { return b.n - a.n; });
  };
  const spots = by(function (t) { return t.branch + ' · ' + t.area + (t.clinic ? ' — ' + t.clinic : '') + ' · ' + t.category; }).filter(function (x) { return x.n > 1; }).slice(0, 10);
  const done = list.filter(function (t) { return !t.open || t.status === MT_ST.FIXED; });
  return { total: list.length, open: list.filter(function (t) { return t.open; }).length, late: list.filter(function (t) { return t.late; }).length,
    stops: list.filter(function (t) { return t.open && t.stops; }).length,
    cost: round2_(list.reduce(function (a, t) { return a + (t.cost || 0); }, 0)),
    avgHours: done.length ? round1_(done.reduce(function (a, t) { return a + t.hours; }, 0) / done.length) : null,
    byBranch: by(function (t) { return t.branch; }), byCategory: by(function (t) { return t.category; }), byPriority: by(function (t) { return t.priority; }), repeats: spots };
}
/** إعدادات البلاغات (التنفيذي والأدمن): الاعتماد لطلبات الفرع، المهلة لكل أولوية، قوائم المناطق والتصنيفات */
function saveMaintConfig_(user, v) {
  if (!(user.screen === 'admin' || user.screen === 'executive')) throw new Error('ERR_FORBIDDEN');
  v = v || {};
  const sla = {};
  MT_PRIORITIES_.forEach(function (p) {
    const n = Number((v.sla || {})[p]);
    if (!(n > 0 && n <= 2000)) throw new Error('ERR_RULE_RANGE:sla');
    sla[p] = n;
  });
  const lst = function (a, def) { const l = (Array.isArray(a) ? a : []).map(function (x) { return clean_(x, 60); }).filter(String); return (l.length ? l : def).join('، '); };
  const vals = { MaintApproval: v.approval ? 1 : 0, MaintSla: JSON.stringify(sla), MaintAreas: lst(v.areas, MT_AREAS_DEFAULT_), MaintCategories: lst(v.cats, MT_CATS_DEFAULT_), MaintRequestCategories: lst(v.reqCats, MT_REQ_CATS_DEFAULT_) };
  withLock_(function () {
    const t = freshTable_('Settings');
    Object.keys(vals).forEach(function (k) {
      const row = t.rows.filter(function (r) { return str_(r.Key) === k; })[0];
      if (!row) append_('Settings', { Key: k, Value: vals[k], Notes: 'بلاغات الفرع والصيانة (من صفحة البلاغات)' });
      else if (str_(row.Value) !== String(vals[k])) setCells_(t, row, { Value: vals[k] });
    });
    logAction_('', 'إعدادات بلاغات الفرع: ' + JSON.stringify(vals), user.name);
  });
  resetMemo_();
  return getMaintConfig_(user);
}
