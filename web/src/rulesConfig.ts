/**
 * Every number the rules use, in one place, so they can be tuned while testing.
 * Points are a backup. The main trigger is "two different signs within a window".
 */
export const RULES = {
  // Main trigger: different kinds of suspicious sign, confirmed within this window.
  signWindowMs: 5 * 60 * 1000,
  signsNeeded: 2,
  signsNeededWithInnocentSign: 3, // a drop-off, bell or a "coming home late" tap raises the bar

  // A frame-based sign must show up in this many frames in a row to count.
  framesToConfirm: 2,

  // Lingering: present this long without anyone pressing the bell.
  lingerMs: 30 * 1000,

  // Going straight in: at the door only, gone within this long.
  straightInMs: 10 * 1000,

  // "Came back": a visit that starts within this long after a flagged visit.
  returnWindowMs: 30 * 60 * 1000,

  // Night is context, not a sign: it adds points but never counts toward the signs.
  nightStartHour: 23,
  nightEndHour: 5,

  // Backup score (0-100). Flag at or above flagAt even without two signs.
  points: {
    triedHandle: 35,
    side: 30,
    lookingInWindow: 25,
    cameBack: 25,
    linger: 20,
    night: 10,
    straightIn: -40,
    comingHome: -30,
    tookPackage: 40,  // seen picking up a package: a sign on its own
    packageGone: 30,  // a package at the door before the visit was gone after it
    dropOff: -20,     // seen putting a package down (courier), or one appeared
    bell: -15,
  },
  watchAt: 40,
  flagAt: 70,
} as const;
