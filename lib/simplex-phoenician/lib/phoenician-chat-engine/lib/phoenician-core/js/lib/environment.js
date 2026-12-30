export function isDesktop() {
  return typeof window !== 'undefined' && !!window.phoenicianHost;
}
