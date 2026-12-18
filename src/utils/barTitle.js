import { reactive } from 'vue';

// A page with a large title tells the bar its text, and whether the title has
// scrolled out of view. The bar then shows the text in its middle. A page
// without a large title leaves `text` empty.
export const barTitle = reactive({
  text: '',
  collapsed: false
});

// Watches a large title element. When the title leaves the area under the bar,
// the bar shows the text. Returns a function that stops the watch.
export function watchLargeTitle(element, text, barHeight = 52) {
  barTitle.text = text;
  barTitle.collapsed = false;
  if (!element || typeof IntersectionObserver === 'undefined') {
    return () => { barTitle.text = ''; };
  }
  const observer = new IntersectionObserver(([entry]) => {
    barTitle.collapsed = !entry.isIntersecting;
  }, { rootMargin: `-${barHeight}px 0px 0px 0px`, threshold: 0 });
  observer.observe(element);
  return () => {
    observer.disconnect();
    barTitle.text = '';
    barTitle.collapsed = false;
  };
}
