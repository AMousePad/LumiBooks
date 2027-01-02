import { applyLessonDelivery, completeLessonCourse, patchLessonCourse, resetLessonCourse, skipCourseSeal } from "../host/lessons";
import { pushState } from "../panel/push";
import { send } from "../host/runtime";
import type { MessageHandlers } from "./types";

export const lessonHandlers = {
  async lesson_delivery(msg, userId) {
    const lessons = await applyLessonDelivery(userId, msg);
    send({ type: "lesson_saved", id: msg.id, userId, lessons }, userId);
    if (msg.message.type !== "lesson_patch") await pushState(userId, msg.message.chatId);
  },

  async lesson_patch(msg, userId) {
    if (msg.course !== "books" && msg.course !== "codex") return;
    // Persist silently: a state push here would re-render over the stage.
    await patchLessonCourse(userId, msg.course, msg.patch ?? {});
  },

  async lesson_complete(msg, userId) {
    if (msg.course !== "books" && msg.course !== "codex") return;
    const grade =
      msg.grade === "gilded" || msg.grade === "silver" || msg.grade === "bronze" || msg.grade === "apprentice"
        ? msg.grade
        : "apprentice";
    const wrong = typeof msg.wrong === "number" && Number.isFinite(msg.wrong) ? Math.max(0, Math.round(msg.wrong)) : 0;
    const total = typeof msg.total === "number" && Number.isFinite(msg.total) ? Math.max(0, Math.round(msg.total)) : 0;
    await completeLessonCourse(userId, msg.course, wrong, total, grade, msg.signedName ?? null, msg.answers);
    await pushState(userId, msg.chatId);
  },

  async lesson_reset(msg, userId) {
    if (msg.course !== "books" && msg.course !== "codex") return;
    await resetLessonCourse(
      userId,
      msg.course,
      msg.mode === "section" ? "section" : "course",
      msg.section,
      msg.answerIds,
    );
    await pushState(userId, msg.chatId);
  },

  async lesson_seal_skip(msg, userId) {
    await skipCourseSeal(userId, msg.course === "codex" ? "codex" : "books");
    await pushState(userId, msg.chatId);
  },
} satisfies Partial<MessageHandlers>;
