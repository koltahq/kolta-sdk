// Valid examples of every shape, for this package's tests and other packages'.
// `satisfies` makes the type checker compare each literal with its type;
// test/fixtures.test.ts validates each one against its schema and writes the
// same data to fixtures/*.json for implementers in other languages.
// setup.rules[].then is the protocol's own field name (§3). It holds an object,
// never a function, so these rules are not thenables when awaited.
/* oxlint-disable unicorn/no-thenable */
import type {
  Action,
  ActionFailure,
  ActionRequest,
  ActionResponse,
  ActionResult,
  ActionResultAccepted,
  BotEvent,
  BotEventType,
  Card,
  ErrorBody,
  EventBatch,
  EventOf,
  EventsAccepted,
  EventType,
  FileUploaded,
  GatewayCallAnswer,
  GatewayCallRequest,
  Hire,
  HireList,
  HireToken,
  Jwks,
  Manifest,
  Me,
  Message,
  ViewActionAnswer,
  ViewQueryAnswer,
} from "./types.js";

/** A calendar assistant: it works when asked (trigger on_demand), with every kind of question, action class and limit. */
export const callyManifest = {
  protocol: "kolta.bot/v1",
  bot: { id: "cally", version: "1.2.0" },
  listing: {
    name: "Cally",
    role: { vi: "Trợ lý lịch", en: "Calendar assistant" },
    category: "productivity",
    tagline: {
      vi: "Xếp lịch họp giúp bạn, khỏi nhắn qua nhắn lại",
      en: "Books your meetings without the back-and-forth",
    },
    description: {
      vi: "Cally đọc lịch của bạn, tìm giờ trống hợp với mọi người, soạn và gửi lời mời, và cho bạn biết hôm nay có gì khi bạn hỏi. Việc gì gửi đi dưới tên bạn, Cally hỏi bạn trước, trừ khi bạn cho phép.",
      en: "Cally reads your calendar, finds times that suit everyone, drafts and sends invites, and tells you what's on when you ask. Anything sent in your name waits for your approval unless you allow it.",
    },
    avatar: { emoji: "📅", color: "#5B8DEF" },
    skills: [
      { vi: "Tìm giờ trống chung", en: "Find a time that suits everyone" },
      { vi: "Gửi lời mời họp", en: "Send meeting invites" },
      { vi: "Tóm tắt lịch trong ngày", en: "Today's agenda" },
    ],
    how_it_works: [
      {
        title: { vi: "Kết nối lịch", en: "Connect your calendar" },
        body: {
          vi: "Chọn Google Calendar hoặc Outlook. Cally chỉ thấy lịch bạn kết nối.",
          en: "Pick Google Calendar or Outlook. Cally only sees the calendar you connect.",
        },
      },
      {
        title: { vi: "Nhắn việc cần xếp", en: "Say what to book" },
        body: {
          vi: "Chỉ cần nhắn: \"đặt họp 30 phút với An tuần này\".",
          en: "Just write: \"book 30 minutes with An this week\".",
        },
      },
      {
        title: { vi: "Duyệt, hoặc để Cally tự làm", en: "Approve, or let Cally act" },
        body: {
          vi: "Bạn chọn mức tự chủ. Lời mời gửi người khác luôn có giới hạn mỗi ngày.",
          en: "You choose the autonomy level. Invites to other people always have a daily cap.",
        },
      },
    ],
    faq: [
      {
        q: { vi: "Cally có đọc email của tôi không?", en: "Does Cally read my email?" },
        a: {
          vi: "Không. Cally chỉ dùng lịch và danh bạ bạn kết nối.",
          en: "No. Cally only uses the calendar and contacts you connect.",
        },
      },
      {
        q: { vi: "Cally có tự làm gì khi tôi không nhắn không?", en: "Does Cally do anything when I don't ask?" },
        a: {
          vi: "Không. Cally chỉ làm việc khi bạn nhắn.",
          en: "No. Cally only works when you ask.",
        },
      },
      {
        q: { vi: "Tôi dừng Cally được không?", en: "Can I stop Cally?" },
        a: {
          vi: "Được, bất cứ lúc nào. Những việc đang chờ duyệt sẽ bị huỷ.",
          en: "Yes, at any time. Anything waiting for your approval is cancelled.",
        },
      },
    ],
    changelog: {
      vi: "1.2.0: đặt phòng họp có phí, trong ngân sách mỗi tháng.",
      en: "1.2.0: book paid meeting rooms within a monthly budget.",
    },
  },
  setup: {
    questions: [
      {
        id: "calendar",
        type: "single",
        label: { vi: "Bạn dùng lịch nào?", en: "Which calendar do you use?" },
        options: [
          { value: "google", label: "Google Calendar" },
          { value: "outlook", label: "Outlook" },
        ],
        default: "google",
        required: true,
      },
      {
        id: "work_hours",
        type: "single",
        label: { vi: "Giờ làm việc", en: "Working hours" },
        help: { vi: "Cally chỉ xếp họp trong khung giờ này.", en: "Cally only books meetings inside these hours." },
        options: [
          { value: "8-17", label: "8:00–17:00" },
          { value: "9-18", label: "9:00–18:00" },
          { value: "10-19", label: "10:00–19:00" },
        ],
        default: "9-18",
        required: true,
      },
      {
        id: "buffer_min",
        type: "number",
        label: { vi: "Nghỉ giữa hai cuộc họp (phút)", en: "Break between meetings (minutes)" },
        min: 0,
        max: 60,
        integer: true,
        default: 10,
      },
      {
        id: "focus_days",
        type: "multi",
        label: { vi: "Ngày không xếp họp", en: "No-meeting days" },
        options: [
          { value: "mon", label: { vi: "Thứ Hai", en: "Monday" } },
          { value: "tue", label: { vi: "Thứ Ba", en: "Tuesday" } },
          { value: "wed", label: { vi: "Thứ Tư", en: "Wednesday" } },
          { value: "thu", label: { vi: "Thứ Năm", en: "Thursday" } },
          { value: "fri", label: { vi: "Thứ Sáu", en: "Friday" } },
        ],
        default: [],
      },
      {
        id: "invite_external",
        type: "single",
        label: { vi: "Lời mời gửi người khác", en: "Invites to other people" },
        options: [
          { value: "auto", label: { vi: "Cally tự gửi, trong giới hạn", en: "Cally sends them, within a cap" } },
          { value: "ask", label: { vi: "Luôn hỏi tôi trước", en: "Always ask me first" } },
        ],
        default: "ask",
        required: true,
      },
      {
        id: "daily_cap",
        type: "number",
        label: { vi: "Tối đa bao nhiêu lời mời mỗi ngày?", en: "At most how many invites a day?" },
        help: { vi: "Từ 1 đến 20.", en: "From 1 to 20." },
        min: 1,
        max: 20,
        integer: true,
        default: 10,
        required: true,
        show_if: { question: "invite_external", in: ["auto"] },
      },
      {
        id: "invite_note",
        type: "text",
        label: { vi: "Lời nhắn kèm lời mời", en: "Note added to invites" },
        help: { vi: "Để trống nếu không cần.", en: "Leave empty if you don't need one." },
        show_if: { question: "invite_external", in: ["auto"] },
      },
      {
        id: "careful",
        type: "toggle",
        label: { vi: "Chế độ thận trọng", en: "Careful mode" },
        help: { vi: "Cally hỏi bạn trước cả những việc nhỏ.", en: "Cally asks before small things too." },
        default: false,
      },
    ],
    autonomy: { max: 4, default: 2 },
    rules: [
      {
        if: { question: "invite_external", in: ["ask"] },
        then: { reclass: { action: "send_invite", class: "always_ask" } },
      },
      {
        // No "in": whenever daily_cap is answered, which show_if allows only for invite_external auto.
        if: { question: "daily_cap" },
        then: { limit: { action: "send_invite", per: "day", max_from: "daily_cap" } },
      },
      {
        if: { question: "careful", in: [true] },
        then: { autonomy: 1, reclass: { action: "cancel_event", class: "risky" } },
      },
      {
        if: { question: "calendar", in: ["outlook"] },
        then: { limit: { action: "create_event", per: "day", max: 10 } },
      },
    ],
  },
  connections: [
    {
      id: "calendar",
      title: { vi: "Lịch", en: "Calendar" },
      connectors: ["google-calendar", "outlook-calendar"],
      required: true,
    },
    {
      id: "contacts",
      title: { vi: "Danh bạ", en: "Contacts" },
      connectors: ["google-contacts"],
      required: false,
      show_if: { question: "calendar", in: ["google"] },
    },
  ],
  actions: [
    {
      id: "find_slots",
      title: { vi: "Xem giờ trống", en: "Check free time" },
      class: "read",
      via: { connection: "calendar", tool: "free_busy" },
      // The connector tool's own argument names.
      params: [
        { name: "attendees", label: { vi: "Người tham dự", en: "Attendees" }, type: "list", required: true },
        { name: "timeMin", label: { vi: "Từ", en: "From" }, type: "datetime", required: true },
        { name: "timeMax", label: { vi: "Đến", en: "To" }, type: "datetime", required: true },
      ],
    },
    {
      id: "draft_agenda",
      title: { vi: "Soạn chương trình họp", en: "Draft an agenda" },
      class: "draft",
      via: "bot",
      params: [
        { name: "title", label: { vi: "Tiêu đề", en: "Title" }, type: "text", editable: true, required: true },
        { name: "agenda", label: { vi: "Nội dung", en: "Agenda" }, type: "longtext", editable: true },
      ],
    },
    {
      id: "create_event",
      title: { vi: "Tạo sự kiện trong lịch của bạn", en: "Create an event in your calendar" },
      class: "minor",
      via: { connection: "calendar", tool: "create_event" },
      params: [
        { name: "title", label: { vi: "Tiêu đề", en: "Title" }, type: "text", editable: true, required: true },
        { name: "start", label: { vi: "Bắt đầu", en: "Starts" }, type: "datetime", editable: true, required: true },
        { name: "end", label: { vi: "Kết thúc", en: "Ends" }, type: "datetime", editable: true },
        { name: "attendees", label: { vi: "Người tham dự", en: "Attendees" }, type: "list" },
      ],
      limit: { per: "day", max: 20, unit: "count" },
      expires_in_s: 86400,
    },
    {
      id: "cancel_event",
      title: { vi: "Huỷ một sự kiện của bạn", en: "Cancel one of your events" },
      class: "minor",
      via: { connection: "calendar", tool: "delete_event" },
      params: [
        { name: "eventId", label: { vi: "Mã sự kiện", en: "Event id" }, type: "text", required: true },
        { name: "title", label: { vi: "Tiêu đề", en: "Title" }, type: "text" },
      ],
      expires_in_s: 3600,
    },
    {
      id: "send_invite",
      title: { vi: "Gửi lời mời họp", en: "Send a meeting invite" },
      class: "spend_or_send",
      via: "bot",
      params: [
        { name: "to", label: { vi: "Gửi tới", en: "To" }, type: "list", required: true },
        { name: "start", label: { vi: "Bắt đầu", en: "Starts" }, type: "datetime", editable: true, required: true },
        { name: "duration_min", label: { vi: "Thời lượng (phút)", en: "Length (minutes)" }, type: "number", editable: true },
        { name: "message", label: { vi: "Lời nhắn", en: "Message" }, type: "longtext", editable: true },
      ],
      limit: { per: "day", max: 20, unit: "count" },
      expires_in_s: 86400,
    },
    {
      id: "book_room",
      title: { vi: "Đặt phòng họp có phí", en: "Book a paid meeting room" },
      class: "spend_or_send",
      via: "bot",
      params: [
        { name: "room", label: { vi: "Phòng", en: "Room" }, type: "text", required: true },
        { name: "start", label: { vi: "Bắt đầu", en: "Starts" }, type: "datetime", required: true },
        { name: "cost", label: { vi: "Chi phí (VND)", en: "Cost (VND)" }, type: "money", required: true },
      ],
      limit: { per: "month", max: 2000000, unit: "amount", amount_param: "cost" },
      expires_in_s: 7200,
    },
    {
      id: "clear_day",
      title: { vi: "Huỷ mọi cuộc họp trong một ngày", en: "Cancel every meeting on a day" },
      class: "risky",
      via: { connection: "calendar", tool: "clear_day" },
      params: [
        { name: "date", label: { vi: "Ngày", en: "Date" }, type: "datetime", required: true },
        { name: "notify", label: { vi: "Báo cho người tham dự", en: "Tell the attendees" }, type: "boolean", editable: true },
      ],
    },
    {
      id: "share_calendar",
      title: { vi: "Chia sẻ lịch của bạn", en: "Share your calendar" },
      class: "always_ask",
      via: { connection: "calendar", tool: "share_calendar" },
      params: [{ name: "email", label: { vi: "Email người nhận", en: "Recipient's email" }, type: "text", required: true }],
    },
  ],
  // A calendar assistant works when asked: no clock, no schedule options.
  schedule: { trigger: "on_demand" },
  ui: {
    suggestions: [
      { vi: "Đặt họp 30 phút với An tuần này", en: "Book 30 minutes with An this week" },
      { vi: "Hôm nay tôi có họp gì?", en: "What's on today?" },
      { vi: "Dời cuộc họp chiều nay sang mai", en: "Move this afternoon's meeting to tomorrow" },
    ],
    stats: [
      { id: "booked", label: { vi: "Cuộc họp đã xếp", en: "Meetings booked" } },
      { id: "hours_saved", label: { vi: "Giờ tiết kiệm", en: "Hours saved" } },
    ],
    views: [
      {
        id: "events",
        title: { vi: "Lịch họp", en: "Meetings" },
        kpis: [
          { id: "this_week", label: { vi: "Tuần này", en: "This week" } },
          { id: "pending", label: { vi: "Chờ phản hồi", en: "Awaiting replies" } },
        ],
        filters: [
          {
            id: "status",
            label: { vi: "Trạng thái", en: "Status" },
            type: "select",
            options: [
              { value: "upcoming", label: { vi: "Sắp tới", en: "Upcoming" } },
              { value: "past", label: { vi: "Đã qua", en: "Past" } },
              { value: "cancelled", label: { vi: "Đã huỷ", en: "Cancelled" } },
            ],
          },
        ],
        search: true,
        columns: [
          { id: "title", label: { vi: "Tiêu đề", en: "Title" }, type: "text" },
          { id: "start", label: { vi: "Bắt đầu", en: "Starts" }, type: "datetime", sortable: true },
          { id: "organizer", label: { vi: "Người tổ chức", en: "Organizer" }, type: "person" },
          { id: "attendees", label: { vi: "Số người", en: "People" }, type: "number", sortable: true },
          { id: "status", label: { vi: "Trạng thái", en: "Status" }, type: "badge" },
          { id: "link", label: { vi: "Mở", en: "Open" }, type: "link" },
        ],
        row_actions: [
          { id: "reschedule", label: { vi: "Dời lịch", en: "Reschedule" }, style: "primary" },
          { id: "agenda", label: { vi: "Soạn chương trình", en: "Draft agenda" }, style: "default" },
          { id: "cancel", label: { vi: "Huỷ", en: "Cancel" }, style: "danger" },
        ],
      },
      {
        id: "invites",
        title: { vi: "Lời mời đã gửi", en: "Invites sent" },
        columns: [
          { id: "to", label: { vi: "Người nhận", en: "To" }, type: "person" },
          { id: "sent_at", label: { vi: "Gửi lúc", en: "Sent" }, type: "datetime" },
          { id: "fit", label: { vi: "Độ hợp giờ", en: "Time fit" }, type: "score" },
        ],
      },
    ],
  },
  service: { history: 20, turn_timeout_s: 120 },
} satisfies Manifest;

/**
 * A recruiting bot that works on a clock (trigger schedule, two options), with
 * a view of every column type and a spend_or_send action whose daily count
 * limit comes from a number question through a rule without "in".
 */
export const remiManifest = {
  protocol: "kolta.bot/v1",
  bot: { id: "remi", version: "2.0.1" },
  listing: {
    name: "Remi",
    role: { vi: "Trợ lý tuyển dụng", en: "Recruiting assistant" },
    category: "recruiting",
    tagline: {
      vi: "Tìm và sàng lọc ứng viên mỗi sáng, bạn chỉ việc chọn",
      en: "Finds and screens candidates every morning; you just pick",
    },
    description: {
      vi: "Remi tìm ứng viên trên LinkedIn cho vị trí bạn tuyển, chấm độ khớp với tiêu chí của bạn và gửi bạn danh sách mỗi sáng. Thư mời đi từ email của bạn, trong giới hạn mỗi ngày bạn đặt.",
      en: "Remi searches LinkedIn for the role you are hiring for, scores each candidate against your criteria and sends you a shortlist every morning. Invites go out from your email, within the daily cap you set.",
    },
    avatar: { emoji: "🧭", color: "#8B5CF6" },
    skills: [
      { vi: "Tìm ứng viên trên LinkedIn", en: "Search LinkedIn" },
      { vi: "Chấm độ khớp với tiêu chí", en: "Score candidates against your criteria" },
      { vi: "Gửi thư mời phỏng vấn", en: "Send interview invites" },
    ],
    how_it_works: [
      {
        title: { vi: "Mô tả vị trí", en: "Describe the role" },
        body: { vi: "Vị trí, cấp bậc và kỹ năng bắt buộc.", en: "Title, seniority and must-have skills." },
      },
      {
        title: { vi: "Kết nối LinkedIn và email", en: "Connect LinkedIn and email" },
        body: {
          vi: "Remi chỉ đọc hồ sơ công khai và gửi thư bằng email bạn kết nối.",
          en: "Remi only reads public profiles and sends mail from the account you connect.",
        },
      },
      {
        title: { vi: "Nhận danh sách mỗi sáng", en: "Get a shortlist every morning" },
        body: { vi: "Bạn chọn ứng viên, Remi lo phần còn lại.", en: "You pick the candidates; Remi handles the rest." },
      },
    ],
    faq: [
      {
        q: { vi: "Remi có tự gửi thư cho ứng viên không?", en: "Does Remi email candidates by itself?" },
        a: {
          vi: "Chỉ khi bạn chọn \"Remi tự gửi\", và không quá số thư mỗi ngày bạn đặt.",
          en: "Only if you choose \"Remi sends them\", and never more than your daily cap.",
        },
      },
    ],
    changelog: { vi: "2.0.1: chấm đúng các kỹ năng viết tắt (k8s, pg).", en: "2.0.1: scores abbreviated skills (k8s, pg) correctly." },
  },
  setup: {
    questions: [
      {
        id: "role_title",
        type: "text",
        label: { vi: "Vị trí đang tuyển", en: "Role you are hiring for" },
        help: { vi: "Ví dụ: Senior Backend Engineer", en: "For example: Senior Backend Engineer" },
        required: true,
      },
      {
        id: "seniority",
        type: "single",
        label: { vi: "Cấp bậc", en: "Seniority" },
        options: [
          { value: "junior", label: "Junior" },
          { value: "mid", label: "Mid" },
          { value: "senior", label: "Senior" },
        ],
        default: "mid",
        required: true,
      },
      {
        id: "skills",
        type: "multi",
        label: { vi: "Kỹ năng bắt buộc", en: "Must-have skills" },
        options: [
          { value: "go", label: "Go" },
          { value: "kubernetes", label: "Kubernetes" },
          { value: "grpc", label: "gRPC" },
          { value: "postgres", label: "PostgreSQL" },
          { value: "react", label: "React" },
        ],
        default: [],
      },
      {
        id: "min_score",
        type: "number",
        label: { vi: "Điểm khớp tối thiểu", en: "Minimum match score" },
        min: 0,
        max: 100,
        default: 70,
      },
      {
        id: "outreach",
        type: "single",
        label: { vi: "Thư mời gửi ứng viên", en: "Invites to candidates" },
        options: [
          { value: "auto", label: { vi: "Remi tự gửi, trong giới hạn", en: "Remi sends them, within a cap" } },
          { value: "ask", label: { vi: "Luôn hỏi tôi trước", en: "Always ask me first" } },
        ],
        default: "ask",
        required: true,
      },
      {
        id: "daily_outreach",
        type: "number",
        label: { vi: "Tối đa bao nhiêu thư mời mỗi ngày?", en: "At most how many invites a day?" },
        min: 1,
        max: 30,
        integer: true,
        default: 10,
        required: true,
        show_if: { question: "outreach", in: ["auto"] },
      },
      {
        id: "show_salary",
        type: "toggle",
        label: { vi: "Ghi khoảng lương trong thư mời", en: "Mention the salary range in invites" },
        default: false,
      },
    ],
    autonomy: { max: 4, default: 2 },
    rules: [
      {
        if: { question: "daily_outreach" },
        then: { limit: { action: "send_outreach", per: "day", max_from: "daily_outreach" } },
      },
      {
        if: { question: "outreach", in: ["auto"] },
        then: { limit: { action: "send_outreach", per: "week", max: 60 } },
      },
      {
        if: { question: "outreach", in: ["ask"] },
        then: { reclass: { action: "send_outreach", class: "always_ask" } },
      },
    ],
  },
  connections: [
    { id: "linkedin", title: "LinkedIn", connectors: ["linkedin"], required: true },
    {
      id: "email",
      title: { vi: "Email gửi thư mời", en: "Email for invites" },
      connectors: ["gmail", "outlook-mail"],
      required: true,
    },
  ],
  actions: [
    {
      id: "search_candidates",
      title: { vi: "Tìm ứng viên trên LinkedIn", en: "Search LinkedIn" },
      class: "read",
      via: { connection: "linkedin", tool: "people.search" },
      params: [
        { name: "keywords", label: { vi: "Từ khoá", en: "Keywords" }, type: "text", required: true },
        { name: "location", label: { vi: "Nơi làm việc", en: "Location" }, type: "text" },
      ],
    },
    {
      id: "shortlist",
      title: { vi: "Thêm vào danh sách ngắn", en: "Add to the shortlist" },
      class: "draft",
      via: "bot",
      params: [
        { name: "candidate", label: { vi: "Ứng viên", en: "Candidate" }, type: "text", required: true },
        { name: "note", label: { vi: "Ghi chú", en: "Note" }, type: "longtext", editable: true },
      ],
    },
    {
      id: "send_outreach",
      title: { vi: "Gửi thư mời phỏng vấn", en: "Send an interview invite" },
      class: "spend_or_send",
      via: { connection: "email", tool: "send_message" },
      params: [
        { name: "to", label: { vi: "Gửi tới", en: "To" }, type: "list", required: true },
        { name: "subject", label: { vi: "Tiêu đề", en: "Subject" }, type: "text", editable: true, required: true },
        { name: "body", label: { vi: "Nội dung", en: "Message" }, type: "longtext", editable: true, required: true },
      ],
      limit: { per: "day", max: 30 },
      expires_in_s: 86400,
    },
    {
      id: "post_job",
      title: { vi: "Đăng tin tuyển dụng có phí", en: "Post a paid job ad" },
      class: "spend_or_send",
      via: "bot",
      params: [
        { name: "board", label: { vi: "Trang tuyển dụng", en: "Job board" }, type: "text", required: true },
        { name: "budget", label: { vi: "Ngân sách (VND)", en: "Budget (VND)" }, type: "money", editable: true, required: true },
      ],
      limit: { per: "month", max: 5000000, unit: "amount", amount_param: "budget" },
      expires_in_s: 172800,
    },
  ],
  schedule: {
    trigger: "schedule",
    options: [
      { id: "weekday_morning", label: { vi: "8:00 các ngày trong tuần", en: "8:00 on weekdays" }, cron: ["0 8 * * MON-FRI"] },
      {
        id: "twice_daily",
        label: { vi: "8:00 và 13:30 các ngày trong tuần", en: "8:00 and 13:30 on weekdays" },
        cron: ["0 8 * * 1-5", "30 13 * * 1-5"],
      },
    ],
    default: "weekday_morning",
    editable: true,
  },
  ui: {
    suggestions: [
      { vi: "Tìm thêm ứng viên Go ở Hà Nội", en: "Find more Go candidates in Hanoi" },
      { vi: "Ai đã trả lời thư mời?", en: "Who replied to the invites?" },
    ],
    stats: [
      { id: "screened", label: { vi: "Hồ sơ đã sàng lọc", en: "Profiles screened" } },
      { id: "interviews", label: { vi: "Buổi phỏng vấn đã hẹn", en: "Interviews booked" } },
    ],
    views: [
      {
        id: "candidates",
        title: { vi: "Ứng viên", en: "Candidates" },
        kpis: [
          { id: "new_today", label: { vi: "Mới hôm nay", en: "New today" } },
          { id: "replied", label: { vi: "Đã trả lời", en: "Replied" } },
        ],
        filters: [
          {
            id: "stage",
            label: { vi: "Giai đoạn", en: "Stage" },
            type: "select",
            options: [
              { value: "found", label: { vi: "Tìm thấy", en: "Found" } },
              { value: "screened", label: { vi: "Đã sàng lọc", en: "Screened" } },
              { value: "invited", label: { vi: "Đã mời", en: "Invited" } },
              { value: "interviewing", label: { vi: "Đang phỏng vấn", en: "Interviewing" } },
            ],
          },
        ],
        search: true,
        columns: [
          { id: "name", label: { vi: "Ứng viên", en: "Candidate" }, type: "person" },
          { id: "headline", label: { vi: "Vị trí hiện tại", en: "Current role" }, type: "text" },
          { id: "years", label: { vi: "Số năm kinh nghiệm", en: "Years of experience" }, type: "number", sortable: true },
          { id: "found_at", label: { vi: "Tìm thấy lúc", en: "Found" }, type: "datetime", sortable: true },
          { id: "stage", label: { vi: "Giai đoạn", en: "Stage" }, type: "badge" },
          { id: "fit", label: { vi: "Độ khớp", en: "Match" }, type: "score", sortable: true },
          { id: "profile", label: { vi: "Hồ sơ", en: "Profile" }, type: "link" },
        ],
        row_actions: [
          { id: "invite", label: { vi: "Mời phỏng vấn", en: "Invite" }, style: "primary" },
          { id: "shortlist", label: { vi: "Thêm vào danh sách", en: "Shortlist" }, style: "default" },
          { id: "reject", label: { vi: "Loại", en: "Reject" }, style: "danger" },
        ],
      },
    ],
  },
  service: { history: 30, turn_timeout_s: 600 },
} satisfies Manifest;

export const minimalManifest = {
  protocol: "kolta.bot/v1",
  bot: { id: "echo", version: "0.1.0" },
  listing: {
    name: "Echo",
    role: "Bot mẫu",
    category: "sample",
    tagline: "Nhắc lại điều bạn nói",
    description: "Bot nhỏ nhất có thể: chỉ trò chuyện, không hành động, không lịch.",
  },
} satisfies Manifest;

// ---------- hires and events ----------

/** A Cally hire: effectiveSetup(callyManifest, config) gives exactly these limits. */
export const hireFixture = {
  id: "hire_01JDZK4R7W2M5Q8T3V6X9B1C4E",
  seq: 7,
  status: "active",
  version: "1.2.0",
  autonomy: 2,
  config: {
    calendar: "google",
    work_hours: "9-18",
    buffer_min: 10,
    focus_days: ["fri"],
    invite_external: "auto",
    daily_cap: 10,
    careful: false,
  },
  // Cally has no schedule options.
  schedule: null,
  limits: [
    { action: "create_event", per: "day", max: 20, used: 1 },
    { action: "send_invite", per: "day", max: 10, used: 3 },
    { action: "book_room", per: "month", max: 2000000, used: 450000 },
  ],
  // contacts applies because calendar is google; the owner has not connected it.
  connections: {
    calendar: { connector: "google-calendar", status: "connected" },
    contacts: { connector: null, status: "missing" },
  },
  owner: { id: "own_9f2c41d07ab35e68", display_name: "Lan", locale: "vi", timezone: "Asia/Ho_Chi_Minh" },
  created_at: "2026-11-20T02:11:09Z",
} satisfies Hire;

/** A Remi hire of the same owner (another owner id: it differs per bot). effectiveSetup gives these limits. */
export const remiHireFixture = {
  id: "hire_01JF2R8N4W6Y9B1D3G5J7L9P2S",
  seq: 3,
  status: "active",
  version: "2.0.1",
  autonomy: 2,
  config: {
    role_title: "Senior Backend Engineer",
    seniority: "senior",
    skills: ["go", "kubernetes"],
    min_score: 75,
    outreach: "auto",
    daily_outreach: 8,
    show_salary: false,
  },
  schedule: { option: "weekday_morning", timezone: "Asia/Ho_Chi_Minh" },
  limits: [
    { action: "send_outreach", per: "day", max: 8, used: 2 },
    { action: "post_job", per: "month", max: 5000000, used: 1200000 },
    { action: "send_outreach", per: "week", max: 60, used: 14 },
  ],
  connections: {
    linkedin: { connector: "linkedin", status: "connected" },
    email: { connector: "gmail", status: "expired" },
  },
  owner: { id: "own_3b7e90c12fd4a856", display_name: "Lan", locale: "vi", timezone: "Asia/Ho_Chi_Minh" },
  created_at: "2026-11-24T09:40:00Z",
} satisfies Hire;

export const hireTokenFixture = {
  value:
    "eyJhbGciOiJFZERTQSIsImtpZCI6ImtvbHRhLTIwMjYtMTEifQ.eyJhdWQiOiJrb2x0YS1tY3AtZ2F0ZXdheSIsInN1YiI6ImhpcmVfMDFKRFpLNFI3VzJNNVE4VDNWNlg5QjFDNEUifQ.bm90LWEtcmVhbC1zaWduYXR1cmU",
  expires_at: "2026-11-29T14:13:22Z",
} satisfies HireToken;

const envelope = {
  protocol: "kolta.bot/v1",
  time: "2026-11-29T14:03:22Z",
  attempt: 1,
  deadline_ms: 120000,
  bot: { id: "cally", version: "1.2.0" },
  hire: hireFixture,
  token: hireTokenFixture,
} satisfies Omit<EventOf<"message.created">, "id" | "type" | "data">;

const ownerMessage = {
  id: "msg_01JE7Q3K2W9R4T6Y8U0I1O3P5A",
  role: "owner",
  text: "đặt họp với An thứ Năm",
  files: [
    {
      id: "file_01JE7Q2Z8X6C4V2B0N8M6L4K2J",
      name: "chuong-trinh.pdf",
      mime: "application/pdf",
      size: 48211,
      url: "https://app.kolta.example/files/file_01JE7Q2Z8X6C4V2B0N8M6L4K2J?exp=1795961602&sig=Zm9v",
    },
  ],
  channel: "web",
  time: "2026-11-29T14:03:21Z",
} satisfies Message;

const inviteParams = {
  to: ["an@example.com"],
  start: "2026-12-03T07:00:00Z",
  duration_min: 30,
  message: "Mình gửi lời mời họp sáng thứ Năm nhé.",
  // Not declared in the Manifest: allowed, and shown as it is. Any JSON.
  conference: { provider: "google_meet", dial_in: false },
};

export const actionFixture = {
  id: "act_01JE7QB4N7M2K9J5H3G1F8D6S4",
  action: "send_invite",
  status: "approved",
  params: { ...inviteParams, start: "2026-12-03T08:00:00Z" },
  edited: ["start"],
  decided_by: "owner",
  decided_at: "2026-11-29T14:09:10Z",
  result: null,
} satisfies Action;

/** §7.3: a connection action the owner approved, which Kolta ran at the MCP Gateway without learning whether it reached the calendar. */
export const actionFailedFixture = {
  id: "act_01JE7QJ6K8M0P2R4T6V8X0Z2B4",
  action: "create_event",
  status: "failed",
  params: { title: "Họp với An", start: "2026-12-03T07:00:00Z", attendees: ["an@example.com"] },
  edited: [],
  decided_by: "owner",
  decided_at: "2026-11-29T14:09:10Z",
  result: { error: "upstream_error", outcome: "unknown", detail: "tools/call: no answer within 60 s" },
} satisfies Action & { result: ActionFailure };

/** One per event type. All are Cally's but schedule.due, which is Remi's: Cally has no schedule. */
export const eventFixtures = {
  "hire.sync": {
    ...envelope,
    id: "evt_01JE7PZ0A1B2C3D4E5F6G7H8J9",
    type: "hire.sync",
    deadline_ms: 10000,
    data: { reason: "config" },
  },
  "message.created": {
    ...envelope,
    id: "evt_01JE7Q3M9X5T2B8K4N6P0R1S2V",
    type: "message.created",
    data: {
      message: ownerMessage,
      history: [
        {
          id: "msg_01JE5A0B1C2D3E4F5G6H7J8K9M",
          role: "owner",
          text: "tuần này tôi rảnh sáng thứ Năm",
          channel: "telegram",
          time: "2026-11-28T09:12:00Z",
        },
        {
          id: "msg_01JE5A0C9D8E7F6G5H4J3K2M1N",
          role: "bot",
          text: "Mình ghi nhớ rồi.",
          time: "2026-11-28T09:12:04Z",
        },
      ],
    },
  },
  "card.action": {
    ...envelope,
    id: "evt_01JE7Q8R2S4T6U8V0W2X4Y6Z8A",
    type: "card.action",
    data: {
      message_id: "msg_01JE7Q4A5B6C7D8E9F0G1H2J3K",
      card_id: "slot_1",
      button_id: "book",
      value: "2026-12-03T07:00:00Z",
    },
  },
  "action.resolved": {
    ...envelope,
    id: "evt_01JE7QC0D2F4H6J8K0M2N4P6Q8",
    type: "action.resolved",
    data: { action: actionFixture },
  },
  "schedule.due": {
    ...envelope,
    id: "evt_01JF3A0000000000000000RUN1",
    type: "schedule.due",
    // Monday 30 November 2026, 08:00 in Ho Chi Minh City.
    time: "2026-11-30T01:00:01Z",
    deadline_ms: 600000,
    bot: { id: "remi", version: "2.0.1" },
    hire: remiHireFixture,
    data: {
      run_id: "run_01JF3A00000000000000000001",
      option: "weekday_morning",
      due_at: "2026-11-30T01:00:00Z",
      manual: false,
      missed: 0,
    },
  },
  "view.query": {
    ...envelope,
    id: "evt_01JE7QD1E3G5J7L9N1Q3S5U7W9",
    type: "view.query",
    deadline_ms: 10000,
    data: {
      view: "events",
      filters: { status: "upcoming" },
      search: "An",
      sort: { column: "start", direction: "asc" },
      cursor: null,
      limit: 50,
    },
  },
  "view.action": {
    ...envelope,
    id: "evt_01JE7QE2F4H6K8M0P2R4T6V8X0",
    type: "view.action",
    deadline_ms: 10000,
    data: { view: "events", row_id: "ev_1", action_id: "cancel" },
  },
  ping: {
    ...envelope,
    id: "evt_01JE7QF3G5J7L9N1Q3S5U7W9Y1",
    type: "ping",
    deadline_ms: 10000,
    // A ping is about the bot, not a hire.
    hire: null,
    token: null,
    data: {},
  },
} satisfies { [T in EventType]: EventOf<T> };

// ---------- bot events ----------

const slotCard = {
  id: "slot_1",
  title: "Thứ Năm 3/12, 14:00–14:30",
  subtitle: "Họp với Nguyễn Minh An",
  avatar: { text: "MA", color: "#8B5CF6" },
  body: "Cả hai đều rảnh. Không trùng giờ nghỉ trưa.",
  score: { value: 92, label: "Độ hợp" },
  metrics: [
    { label: "Còn trống", value: "2 giờ", note: "trước và sau", tone: "good" },
    { label: "Múi giờ", value: "GMT+7" },
  ],
  badges: [{ text: "Đề xuất", tone: "good" }],
  tags: ["Trực tuyến", "Google Meet"],
  fields: [
    { label: "Người tham dự", value: "an@example.com" },
    { label: "Thời lượng", value: "30 phút" },
  ],
  steps: { items: ["Tìm giờ", "Gửi lời mời", "Đã xác nhận"], current: 0 },
  link: { url: "https://calendar.google.com/calendar/r/week/2026/12/3", label: "Xem trong lịch" },
  buttons: [
    { id: "book", label: "Đặt giờ này", style: "primary", value: "2026-12-03T07:00:00Z" },
    { id: "other", label: "Tìm giờ khác", style: "default" },
  ],
} satisfies Card;

/** The card of §6.1. */
const candidateCard = {
  id: "c1",
  title: "Nguyễn Minh An",
  subtitle: "Senior Backend · 6 năm",
  avatar: { text: "MA", color: "#8B5CF6" },
  body: "Khớp 4/5 tiêu chí.",
  score: { value: 87, label: "Độ khớp" },
  metrics: [{ label: "Lương mong muốn", value: "62 triệu", note: "trong khoảng lương", tone: "good" }],
  badges: [{ text: "Mới", tone: "info" }],
  tags: ["Go", "Kubernetes", "gRPC"],
  fields: [{ label: "Kinh nghiệm", value: "6 năm Go" }],
  steps: { items: ["Tìm thấy", "Sàng lọc", "Mời"], current: 1 },
  link: { url: "https://www.linkedin.com/in/nguyen-minh-an", label: "Xem hồ sơ" },
  buttons: [
    { id: "invite", label: "Mời phỏng vấn", style: "primary", value: "an-123" },
    { id: "skip", label: "Bỏ qua" },
  ],
} satisfies Card;

const MESSAGE_EVENT = eventFixtures["message.created"].id;
const SCHEDULE_EVENT = eventFixtures["schedule.due"].id;

/** One per bot event type. */
export const botEventFixtures = {
  "message.delta": {
    type: "message.delta",
    in_reply_to: MESSAGE_EVENT,
    message_id: "m-01",
    delta: "Mình tìm được 2 giờ trống ",
  },
  "message.complete": {
    type: "message.complete",
    id: "m-01-complete",
    in_reply_to: MESSAGE_EVENT,
    message_id: "m-01",
    text: "Mình tìm được **2 giờ trống** chung với An vào thứ Năm:",
    cards: [slotCard],
    files: ["file_01JE7QG4H6K8M0P2R4T6V8X0Z2"],
    suggestions: ["Đặt 14:00", "Tìm ngày khác"],
    finish_reason: "stop",
  },
  error: {
    type: "error",
    in_reply_to: MESSAGE_EVENT,
    code: "calendar_unavailable",
    message: "Google Calendar đang không trả lời. Bạn thử lại sau ít phút nhé.",
    retryable: true,
  },
  progress: {
    type: "progress",
    in_reply_to: MESSAGE_EVENT,
    text: "Đang xem lịch của An",
  },
  report: {
    type: "report",
    id: "report-run_01JF3A00000000000000000001",
    in_reply_to: SCHEDULE_EVENT,
    title: "5 ứng viên mới cho Senior Backend Engineer",
    summary: "Sáng nay Remi tìm được **5 ứng viên** đạt từ 75 điểm. Người khớp nhất là _Nguyễn Minh An_.",
    cards: [candidateCard],
    run_id: "run_01JF3A00000000000000000001",
    highlight: true,
  },
  stats: {
    type: "stats",
    items: [
      { id: "booked", value: 12, unit: "cuộc", trend: "up" },
      { id: "hours_saved", value: "4 giờ 30 phút", trend: "flat" },
    ],
  },
  attention: {
    type: "attention",
    code: "calendar_expired",
    title: "Cần kết nối lại Google Calendar",
    detail: "Quyền truy cập lịch đã hết hạn. Cally không xem được lịch cho tới khi bạn kết nối lại.",
    severity: "blocking",
    resolve: { kind: "connection", connection: "calendar" },
  },
  "attention.clear": { type: "attention.clear", code: "calendar_expired" },
} satisfies { [T in BotEventType]: Extract<BotEvent, { type: T }> };

/** The other two attention.resolve kinds (the connection kind is in botEventFixtures.attention). */
export const attentionResolveFixtures = [
  {
    type: "attention",
    code: "work_hours_missing",
    title: "Chưa có giờ làm việc",
    detail: "Hãy chọn giờ làm việc để Cally biết khi nào được xếp họp.",
    severity: "warning",
    resolve: { kind: "setup", question: "work_hours" },
  },
  {
    type: "attention",
    code: "room_account",
    title: "Tài khoản đặt phòng cần xác minh",
    detail: "Nhà cung cấp phòng họp yêu cầu xác minh email.",
    severity: "warning",
    resolve: {
      kind: "link",
      url: "https://rooms.example.com/verify",
      label: { vi: "Xác minh", en: "Verify" },
    },
  },
] satisfies BotEvent[];

// ---------- Bot API bodies ----------

export const botApiFixtures = {
  eventBatch: { events: [botEventFixtures.progress, botEventFixtures["message.complete"]] },
  emptyEventBatch: { events: [] },
  eventsAccepted: { accepted: 2 },
  actionRequest: {
    idempotency_key: "invite-an-2026-12-03",
    action: "send_invite",
    params: inviteParams,
    note: "An rảnh sáng thứ Năm.",
  },
  actionResponseRun: {
    action_id: "act_01JE7QA1B2C3D4E5F6G7H8J9K0",
    decision: "run",
    reason: "allowed",
    expires_at: null,
  },
  actionResponseAsk: {
    action_id: "act_01JE7QB4N7M2K9J5H3G1F8D6S4",
    decision: "ask",
    reason: "needs_level_4",
    expires_at: "2026-11-30T14:03:30Z",
  },
  // Nothing was recorded, so there is no action id.
  actionResponseDeny: {
    action_id: null,
    decision: "deny",
    reason: "unknown_action",
    expires_at: null,
  },
  actionResponseDenyRecorded: {
    action_id: "act_01JE7QC5P8N3L0K6J4H2G9F7D5",
    decision: "deny",
    reason: "hire_paused",
    expires_at: null,
  },
  actionResult: { status: "done", summary: "Đã gửi lời mời cho An." },
  actionResultAccepted: { ok: true },
  action: actionFixture,
  actionFailed: actionFailedFixture,
  hire: hireFixture,
  hireToken: hireTokenFixture,
  hireList: { hires: [hireFixture], next_cursor: null },
  /** Cally's answer to eventFixtures["view.query"]: one cell of each column type of its events view. */
  viewQueryAnswer: {
    kpis: { this_week: 4, pending: "1/3" },
    rows: [
      {
        id: "ev_1",
        cells: {
          title: "Họp với An",
          start: "2026-12-03T07:00:00Z",
          organizer: { name: "Lan", subtitle: "lan@example.com", avatar: { text: "L", color: "#5B8DEF" } },
          attendees: 2,
          status: { text: "Sắp tới", tone: "info" },
          link: { url: "https://calendar.google.com/calendar/event?eid=ZXZfMQ", label: "Mở trong lịch" },
        },
      },
      {
        id: "ev_2",
        cells: {
          title: "Họp nhóm sản phẩm",
          start: "2026-12-04T02:00:00Z",
          organizer: { name: "Bình" },
          attendees: 6,
          status: { text: "Chờ phản hồi", tone: "warn" },
          link: null,
        },
      },
    ],
    next_cursor: null,
    total: 2,
    as_of: "2026-11-29T14:00:00Z",
  },
  viewActionAnswer: { refresh: true, toast: { vi: "Đã huỷ cuộc họp", en: "Meeting cancelled" }, events: [] },
  fileUploaded: { file_id: "file_01JE7QG4H6K8M0P2R4T6V8X0Z2" },
  me: {
    id: "cally",
    service_url: "https://bots.example.com/cally/kolta",
    versions: [
      { version: "1.0.0", state: "retired" },
      { version: "1.1.0", state: "published" },
      { version: "1.2.0", state: "published" },
    ],
  },
  error: { error: "invalid_body", message: "title is required", at: "/events/0/cards/1/title" },
  jwks: {
    keys: [
      {
        kty: "AKP",
        alg: "ML-DSA-65",
        pub: "hdTi3DAY9P80CkBFI9ZLoUiTeylkjI73J9scv1z-U47h7pkFDZM9ByI6cZE2K7IWKCxicf8q5GrHoIe8I00w-IZpaqnXZcfuQT770_cgPDdcX-uQx3iecW2Soj52pTnFUJTfDQJLsStlVB-4qkfNNKohY_h05TdVdzwH9PSbyup-SzO2S3d9teMi1w2R6lJBsQOyRcSSYXkSYQNzckuDxgvqhPrH9cTXzHLnxF20eB6qifh8vYZk3nb_Ip2Rk9ZTlnF6vk7NY8L4yInFiK-ahl6I6frQodwrnDTPe91K08u111XJM12OLrTOxuLq51dsvP6hND5f8LADDoF_VzQ4EzSy7qBvKbT1lKV-f0sOt2LU26hpv0UwS719mx078IwaM33dGifw3XvitPSPS0OBMRM5V_hG-_dQVQ1QpWUbwv49OVTKeaWyjP5RRVKVHpVwvAigGeL1yTWH0I5YspOpxlZ8LtOQ3SSJuJPhKy7k54Dqd303Uv4d3ikmYqVZ4_7KJZKkpuy_UuJshnkrtNG9c0PmfNqbarxyY0P8Zmzep_z4HkhN4nqgOJOp0VXrIrH3617Un-3C1h_TS0kDQAtU8y-5S_jCtX34kv2E99_ohCGVgFnJSqBRphS2T07tDJJ3KVo9vOTRT4B8aWIt2yi0H3V6jWA3Uoxn32UymKEGqiq6bkQXRgfav5V2m2_ld8lQN7iuyX8dO-p1N6RnsSGwWqQd7jZ2buZY-iZ4ldLlLktrPH1utCGgNxVIPLckOi6RmCL-WvWif3VvNkz9gkFqHppiYw7q7MqbxqdcsAhGbJOuXUS7t_6uGXT1D-kpepoWAnI9xBViGlIPTPbOBsj-sCA-vVpznHZnyY1SQAJBb9ZwdnA3TtVWbplK63kq-U3I20r8xrp8T_B9vbwdqEC5S-E9x3dZ5gfdRKiPaUxRmIGWtkJJ6M9A4Hi_eLZDqaye8o38OO_Xp5fwqw7LoQE-p2L-MnqPp1shkpokv9EVILO4jMWo4DJK10JTXnJEkIHpWNq_JZ6Eru-dQIuF7TV8EKckcv91AQonHyEj6DZ7HCrfRXCGvT3gApQ2MXsOY5OUM1ABbzxoRiYs-38KQ1EyA84nBkg0RVKdMq06-tZ8qoo0mbbFxo0FlVToJG8MKdR61VNTBX6DKnrxJ6lEkGl5tz2L6vCI_wB3ZSotXNdjZDlu_YubdPAOpQTN1Aq3ZxrNIAk3TXnIW4OeJ9BqLQF0Ipsd1WYwrwh90M7BM4bGeEiOScYdqbYFqZnQxm4PfU45PjkBxQv_Y53KHmNIP07m4HpwUD8FURnIj6KEsDPpOC-1Ysm7S3QgYA0OU-a9vX34pk8DlDVQi6FYD55e0AhGXKiSKJV7CLhGFrFmDZsbm64MoCg_IbjmsmR4vq_ccKA9xTBYQmQ2zgRaTJMK0G-pjo6KMM9xIX-c_6ANBhGfD_1VCrjsgjkZHzeVLpcLuciYKDXZ2lVwipm4Ynco5AGtjSEsX6bdWcux2ksQfaO1bCn8WvhQWirQfy7loSbTgmpuGLk6ZPSBqxaPyu7jcjbLCRpMI1hvAjr7UaSZzbS-QJ_qJYgTQprwh6LQnt-Q7NOIqeXKIsi2V5YUFygJXpC7jo8MkptjCWicrBU0ca9MApb7TjA6I3h93dYcVP6y-Up2SR9EIcuPdxlgGFykVET9U0soTOd7vVRC81PoGpmDEm79quPdDMzNDHkO4IPs4gr9yzW4Cw8Srjfb6Kxq3-GLl18CM8eqRHPjah18gBUTDmHlzwlIFhr3cCLXVKHaHBmUBlc1HbrjuXiKCKs4Vbuh1Li9TwtMdPmEV__NWsyAAr599dtopNPzJMGIQAh8lvH-ESsdgkqe-9WWfSET_B1z8ZGzNXz_MB6BkWgOr8HGhSv5lIcFY4jYKk3oPwTAp8NiG7dkkK6Kypz6UOF6fyadJyftGuWlfY3VbEqy0BbnPAwOkfgWY7UVodUUI5kHziITLMer1GGb2PGlzIeVNcRK-siL3Zkc-_6cw_bI4hC-Y0sIF1pZmgbN1TmtlGUzEeQ3tylOjt63ETXlMHKucrEyuXLMyPRE4p4GKYHdJ6MX19SBz7TTEq3y_9ZNtkkagusdNxre0qmgikkaV56lA5-lBGhcaG3dBny0gqwLK-loPiJ-eYosNYzug5V0hV6GowJHUYrVy5Ve4XY9DJiWeh2FoTp-988bXNSHKbMQ54XNTwdj2O-Q_QD-vUt7Bf_1YtwLZLarxVRDc34AJmzR8fn_NwefvK1c8mnZ7VI0u-ThUawB-D03lw5N5zLZ6EAJ-vEQ4eB__a34-j3sRxJNfmHwRvrm-NiALUR74VvVRkZQQSUbyerfLzUxx2jnZuLx0NcoPD95SsVoQPhwPZYobNl1yIz3uIVzDgjvnpTHchqTl7FKgsVTaAdnklOCWWc7KxZwwHNRfpB0D-l3fjdhTY8g3-x89mC1nIRgJ9yt4_SdAPPqScuWiSldMRELyhj_JuuLeEhlbHGfyCWDf7JwAKYuxoo4-hOFZWt8RD42A7PphZ2cuDxh6zMsxZvva9OlrHFjcZn5DhD7u9XjyK37TvGmFTLA_vqA0PVY3zhs00c53Lk",
        kid: "eYQKGDZbQQ8D7cxvM5OETJ3FdOLvp5M0UThfzE2Ad6w",
      },
    ],
  },
} satisfies {
  eventBatch: EventBatch;
  emptyEventBatch: EventBatch;
  eventsAccepted: EventsAccepted;
  actionRequest: ActionRequest;
  actionResponseRun: ActionResponse;
  actionResponseAsk: ActionResponse;
  actionResponseDeny: ActionResponse;
  actionResponseDenyRecorded: ActionResponse;
  actionResult: ActionResult;
  actionResultAccepted: ActionResultAccepted;
  action: Action;
  actionFailed: Action;
  hire: Hire;
  hireToken: HireToken;
  hireList: HireList;
  viewQueryAnswer: ViewQueryAnswer;
  viewActionAnswer: ViewActionAnswer;
  fileUploaded: FileUploaded;
  me: Me;
  error: ErrorBody;
  jwks: Jwks;
};

// ---------- the MCP Gateway (§9) ----------

/** Cally creating an event at the gateway, and one answer of each status (a 409 is botApiFixtures.error's shape). */
export const gatewayFixtures = {
  callRequest: {
    connection: "calendar",
    tool: "create_event",
    arguments: { title: "Họp với An", start: "2026-12-03T07:00:00Z", attendees: ["an@example.com"] },
    idempotency_key: "event-an-2026-12-03",
    note: "An rảnh sáng thứ Năm.",
  },
  done: {
    status: "done",
    result: {
      content: [{ type: "text", text: "Đã tạo sự kiện \"Họp với An\"." }],
      structuredContent: { id: "ev_1", htmlLink: "https://calendar.google.com/calendar/event?eid=ZXZfMQ" },
    },
  },
  failed: { status: "failed", error: "Google Calendar không trả lời", outcome: "unknown" },
  /** The gateway's 502 when the connector answered badly: `detail` is the gateway's own words. */
  failedUpstream: { status: "failed", error: "upstream_error", detail: "tools/call answered HTTP 500", outcome: "unknown" },
  /** The gateway's 502 when the tool ran and refused: `result` carries the tool's explanation. */
  failedToolError: {
    status: "failed",
    error: "tool_error",
    outcome: "sent",
    result: { content: [{ type: "text", text: "Giờ này đã có lịch khác." }], isError: true },
  },
  pendingApproval: { status: "pending_approval", action_id: "act_01JE7QH5J7L9N1Q3S5U7W9Y1A3" },
  denied: { status: "denied", reason: "unknown_action" },
} satisfies {
  callRequest: GatewayCallRequest;
  done: GatewayCallAnswer;
  failed: GatewayCallAnswer;
  failedUpstream: GatewayCallAnswer;
  failedToolError: GatewayCallAnswer;
  pendingApproval: GatewayCallAnswer;
  denied: GatewayCallAnswer;
};
