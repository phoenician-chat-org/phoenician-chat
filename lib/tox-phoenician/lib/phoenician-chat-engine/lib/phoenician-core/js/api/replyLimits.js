const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BAD_REPLIES_PER_DAY = 3;

const happenedWithin = (at, span) => at !== null && Math.abs(Date.now() - at) < span;

export function createReplyLimits() {
  let badReplies = [];
  let startedOverAt = null;
  let confirmedAgainAt = null;

  return {
    noteBadReply() {
      badReplies.push(Date.now());
    },
    forgetBadReplies() {
      badReplies = [];
    },
    hasTooManyBadReplies() {
      badReplies = badReplies.filter((at) => happenedWithin(at, DAY_MS));
      return badReplies.length >= BAD_REPLIES_PER_DAY;
    },
    noteStartedOver() {
      startedOverAt = Date.now();
    },
    mayStartOver() {
      return !happenedWithin(startedOverAt, DAY_MS);
    },
    takeHourlyConfirmation() {
      if (happenedWithin(confirmedAgainAt, HOUR_MS)) return false;
      confirmedAgainAt = Date.now();
      return true;
    },
  };
}
