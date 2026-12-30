export const BOTTOM_SLACK_PX = 40;

export function isAtBottom(scroller, slack = BOTTOM_SLACK_PX) {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < slack;
}

export function createTranscriptStick({ win, ResizeObserver = win?.ResizeObserver } = {}) {
  let scroller = null;
  let composer = null;
  let observer = null;
  let shownKey = null;
  let stuck = true;
  let readingAt = 0;

  const settle = () => {
    if (scroller && stuck) scroller.scrollTop = scroller.scrollHeight;
  };
  const remember = () => {
    stuck = isAtBottom(scroller);
    readingAt = scroller.scrollTop;
  };

  win?.addEventListener('resize', settle);
  win?.visualViewport?.addEventListener('resize', settle);

  function detach() {
    scroller?.removeEventListener('scroll', remember);
    scroller?.removeEventListener('load', settle, true);
    composer?.removeEventListener('focus', settle);
    observer?.disconnect();
    scroller = null;
    composer = null;
    observer = null;
  }

  function attach(next, key, nextComposer = null) {
    detach();
    if (!next) {
      shownKey = null;
      return;
    }
    if (key !== shownKey) stuck = true;
    shownKey = key;
    scroller = next;
    composer = nextComposer;
    scroller.addEventListener('scroll', remember);
    scroller.addEventListener('load', settle, true);
    composer?.addEventListener('focus', settle);
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(settle);
      observer.observe(scroller);
      for (const child of scroller.children) observer.observe(child);
    }
    if (stuck) settle();
    else scroller.scrollTop = readingAt;
  }

  return { attach, settle, stuck: () => stuck };
}
