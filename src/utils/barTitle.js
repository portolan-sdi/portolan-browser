import { reactive } from 'vue';

// A page with a large title tells the bar its text, and whether the title has
// scrolled out of view. The bar then shows the text in its middle. A page
// without a large title leaves `text` empty.
export const barTitle = reactive({
  text: '',
  collapsed: false
});

// The height of the bar: the title counts as scrolled away under it.
const BAR_HEIGHT = 52;

// The watch that wrote last owns the bar. A page that stops its watch after
// the next page started one must not clear the newer page's title.
let writer = 0;

// Watches a large title element. When the title leaves the area under the bar,
// the bar shows the text. Returns a function that stops the watch.
export function watchLargeTitle(element, text) {
  const token = ++writer;
  barTitle.text = text;
  barTitle.collapsed = false;
  const clear = () => {
    if (token !== writer) {
      return;
    }
    barTitle.text = '';
    barTitle.collapsed = false;
  };
  if (!element || typeof IntersectionObserver === 'undefined') {
    return clear;
  }
  const observer = new IntersectionObserver(([entry]) => {
    if (token === writer) {
      barTitle.collapsed = !entry.isIntersecting;
    }
  }, { rootMargin: `-${BAR_HEIGHT}px 0px 0px 0px`, threshold: 0 });
  observer.observe(element);
  return () => {
    observer.disconnect();
    clear();
  };
}
