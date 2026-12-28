// Use the accessibility and DOM model from the isolated test browser to drive
// the production closed shadow root without changing how Twitch sees it.
export async function controls(ctx, page) {
  const session = await ctx.newCDPSession(page)
  await session.send('DOM.enable')
  const read = async (selector, expr) => {
    const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true })
    const id = (
      await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#twr-instant-replay' })
    ).nodeId
    const host = (await session.send('DOM.describeNode', { nodeId: id, depth: 1, pierce: true })).node
    const shadow = host.shadowRoots[0]
    const node = (await session.send('DOM.resolveNode', { backendNodeId: shadow.backendNodeId })).object
    try {
      const value = await session.send('Runtime.callFunctionOn', {
        objectId: node.objectId,
        functionDeclaration: 'function(s){const el=this.querySelector(s);return (' + expr + ')}',
        arguments: [{ value: selector }],
        returnByValue: true,
      })
      if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description)
      return value.result.value
    } finally {
      await session.send('Runtime.releaseObject', { objectId: node.objectId })
    }
  }
  const rect = (selector) => read(selector, 'el.getBoundingClientRect().toJSON()')
  const click = async (selector, frac = 0.5) => {
    const r = await rect(selector)
    if (!r.width) throw Error('Control hidden: ' + selector)
    await page.mouse.click(r.left + r.width * frac, r.top + r.height / 2)
  }
  const drag = async (selector, dx, frac = 0.5, dy = 0) => {
    const r = await rect(selector)
    const x = r.left + r.width * frac,
      y = r.top + r.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 6 })
    await page.mouse.up()
  }
  const speed = async (n) => {
    const i = [0.25, 0.5, 1, 1.25, 1.5, 2, 5, 10].indexOf(n)
    await read('.listen select.rate', 'el.focus()')
    await page.keyboard.press('Home')
    for (let j = 0; j < i; j++) await page.keyboard.press('ArrowDown')
    return read('.listen select.rate', '[Number(el.value), this.querySelector("#replay")?.playbackRate]')
  }
  return { read, rect, click, drag, speed }
}
