"use strict";

// The splash is not decoration: the window behind it is reading the relay's
// state, looking for a browser and asking whether a newer build exists, and it
// cannot say anything true until that finishes. These lines advance on their own
// so the wait has a shape, and the last one stays until the window takes over.
const steps = ["#l1", "#l2", "#l3", "#l4"].map(selector => document.querySelector(selector));

let index = 0;
function advance() {
  if (index >= steps.length) return;
  steps[index].classList.add("on");
  index += 1;
}

advance();
const timer = setInterval(() => {
  advance();
  if (index >= steps.length) clearInterval(timer);
}, 380);
