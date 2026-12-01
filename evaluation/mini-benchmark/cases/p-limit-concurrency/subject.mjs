export function limiter(capacity) {
  let active = 0;
  const queue = [];
  function pump() {
    if (active >= capacity || !queue.length) return;
    active++;
    const { task, resolve, reject } = queue.shift();
    Promise.resolve().then(task).then(resolve, reject).finally(() => { active--; pump(); });
  }
  return {
    run: task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); pump(); }),
    clearQueue() { queue.length = 0; active = 0; },
    get activeCount() { return active; },
  };
}
