const $ = id => document.getElementById(id)

const STATUS = {
  pending: 'Waiting',
  publishing: 'Publishing',
  sent: 'Published',
  failed: 'Not published',
  unconfirmed: 'Not confirmed',
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter(Boolean))
  return node
}

/** Only changes the page when the content is different, so focus and selections survive. */
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text
}

async function call(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Post-Once': '1' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) location.href = '/login'
  const data = await res.json()
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong.')
  return data
}

let state
let groupsLoaded = false
let lastPosts = ''
let lastAccounts = ''

async function refresh() {
  try {
    state = await call('/api/state')
  } catch {
    setText($('headline'), 'The app is not running')
    setText($('subline'), ['localhost', '127.0.0.1'].includes(location.hostname)
      ? 'Open it again with start.bat. This page reconnects by itself.'
      : 'The server may be starting, which can take a few minutes. This page reconnects by itself.')
    return
  }
  render()
}

function render() {
  const { whatsapp, missing } = state
  $('log-out').hidden = !state.canLogOut
  renderHeadline(whatsapp, missing)
  renderView()
  renderSetup()
  renderPosts()
}

function renderHeadline(whatsapp, missing) {
  if (!missing.length) {
    setText($('headline'), 'Ready for the next flyer')
    setText($('subline'), `Send an image in ${state.group} with a caption that starts with #post.`)
  } else if (missing.length === 1 && missing[0] === 'WhatsApp' && whatsapp.state === 'connecting') {
    setText($('headline'), 'Connecting to WhatsApp')
    setText($('subline'), 'Flyers sent in the meantime are picked up once it is back.')
  } else {
    setText($('headline'), 'Not ready yet')
    setText($('subline'), `Still needed in Setup: ${missing.join(', ')}.`)
  }
}

function renderView() {
  const view = location.hash.slice(1) || (state.missing.length && !state.posts.length ? 'setup' : 'posts')
  for (const name of ['posts', 'setup']) {
    $(name).hidden = name !== view
    const link = document.querySelector(`nav a[href="#${name}"]`)
    if (name === view) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
}

function renderSetup() {
  const { whatsapp, buffer, group, channel, missing } = state
  const open = whatsapp.state === 'open'
  const done = (id, ok) => $(id).classList.toggle('done', ok)

  done('step-whatsapp', open)
  $('wa-qr').hidden = !whatsapp.qr
  if (whatsapp.qr && $('qr').src !== whatsapp.qr) $('qr').src = whatsapp.qr
  setText($('wa-text'), open ? `Linked${whatsapp.name ? ` as ${whatsapp.name}` : ''}.` : whatsapp.state === 'connecting' ? 'Connecting...' : '')
  $('wa-problem').hidden = !whatsapp.problem
  setText($('wa-problem'), whatsapp.problem ?? '')
  $('unlink').hidden = !open

  done('step-group', Boolean(group))
  if (open && !groupsLoaded) loadGroups()
  if (!open) groupsLoaded = false

  done('step-channel', Boolean(channel))
  setText($('channel-now'), channel
    ? `Posting to ${channel}. Paste another link to change it.`
    : 'Create the Channel with the spare number, or make that number an admin. Then paste its link.')

  done('step-buffer', buffer.hasKey && !['Facebook', 'Instagram', 'LinkedIn'].some(n => missing.includes(n)))
  $('key').placeholder = buffer.hasKey ? 'Saved. Paste a new key to replace it.' : ''
  $('accounts').hidden = !buffer.hasKey
  setText($('buffer-error'), buffer.error ?? '')
  const signature = JSON.stringify(buffer.services)
  if (signature !== lastAccounts) {
    lastAccounts = signature
    $('account-list').replaceChildren(...buffer.services.map(accountRow))
  }
}

function accountRow({ service, label, chosen, options }) {
  const id = `account-${service}`
  if (!options.length) {
    return el('div', { className: 'account' },
      el('label', { textContent: label }),
      el('p', { className: 'error', textContent: `No ${label} account in Buffer. Connect it there, then check again.` }))
  }
  const select = el('select', { id }, ...options.map(o => el('option', { value: o.id, textContent: o.name, selected: o.id === chosen })))
  const error = el('p', { className: 'error', textContent: options.find(o => o.id === chosen)?.problem ?? '' })
  select.addEventListener('change', () => run(select, error, () => call('/api/buffer-account', { service, id: select.value })))
  return el('div', { className: 'account' }, el('label', { htmlFor: id, textContent: label }), select, error)
}

async function loadGroups() {
  groupsLoaded = true
  const error = $('group-form').querySelector('.error')
  try {
    const groups = await call('/api/groups')
    $('group').replaceChildren(
      el('option', { value: '', textContent: groups.length ? 'Choose a group' : 'This number is not in any group yet' }),
      ...groups.map(g => el('option', { value: g.id, textContent: g.name, selected: g.id === state.groupId })))
    error.textContent = ''
  } catch (err) {
    error.textContent = err.message
  }
}

function renderPosts() {
  $('no-posts').hidden = state.posts.length > 0
  const signature = JSON.stringify(state.posts)
  if (signature === lastPosts) return
  lastPosts = signature
  $('post-list').replaceChildren(...state.posts.map(postRow))
}

const date = ms => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })

function postRow(post) {
  const when = {
    scheduled: `Goes out ${date(post.publishAt)}. Sent by ${post.sender}.`,
    cancelled: `Cancelled. Sent by ${post.sender} on ${date(post.createdAt)}.`,
  }[post.state] ?? `Sent by ${post.sender} on ${date(post.createdAt)}.`
  const waiting = post.state === 'scheduled'
  const error = el('p', { className: 'error', role: 'alert' })

  return el('article', { className: 'post' },
    el('a', { className: 'flyer', href: `/flyer/${post.id}`, target: '_blank' },
      el('img', { src: `/flyer/${post.id}`, alt: 'Flyer', loading: 'lazy' })),
    el('div', {},
      el('p', { className: 'caption', textContent: post.caption }),
      el('p', { className: 'when', textContent: when }),
      !waiting && post.state !== 'cancelled' && el('ul', { className: 'results' }, ...post.results.map(r => resultRow(post, r, error))),
      waiting && el('div', { className: 'actions' },
        button('Publish now', '', error, () => call('/api/publish-now', { id: post.id })),
        button('Cancel post', 'quiet', error, () => call('/api/cancel', { id: post.id }))),
      error))
}

function resultRow(post, r, error) {
  const url = /^https:\/\//.test(r.link ?? '') ? r.link : null
  const canRetry = r.status === 'failed' || r.status === 'unconfirmed'
  const checkOnly = r.status === 'unconfirmed' && r.target !== 'channel'
  const retry = () => {
    if (r.status === 'unconfirmed' && !checkOnly && !confirm('This may already be in the Channel. Post it again?')) return
    return call('/api/retry', { id: post.id, target: r.target })
  }
  return el('li', { className: r.status },
    el('span', { className: 'name', textContent: r.label }),
    el('span', { className: 'status', textContent: STATUS[r.status] }),
    el('span', { className: 'action' },
      url && el('a', { href: url, target: '_blank', rel: 'noreferrer', textContent: 'Open post' }),
      canRetry && button(checkOnly ? 'Check again' : 'Try again', 'quiet', error, retry)),
    r.error && el('span', { className: 'why', textContent: r.error }))
}

function button(text, className, error, action) {
  const node = el('button', { type: 'button', className, textContent: text })
  node.addEventListener('click', () => run(node, error, action))
  return node
}

/** Runs an action with the control disabled, and shows what went wrong next to it. */
async function run(control, error, action) {
  control.disabled = true
  error.textContent = ''
  try {
    await action()
    await refresh()
    return true
  } catch (err) {
    error.textContent = err.message
    return false
  } finally {
    control.disabled = false
  }
}

function onSubmit(id, action) {
  const form = $(id)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const ok = await run(form.querySelector('button'), form.querySelector('.error'), action)
    if (ok) form.querySelectorAll('input').forEach(input => { input.value = '' })
  })
}

onSubmit('group-form', () => call('/api/group', { id: $('group').value }))
onSubmit('channel-form', () => call('/api/channel', { link: $('channel').value }))
onSubmit('key-form', () => call('/api/buffer-key', { key: $('key').value }))
$('reload-groups').addEventListener('click', loadGroups)
$('reload-accounts').addEventListener('click', () => run($('reload-accounts'), $('buffer-error'), () => call('/api/buffer-refresh', {})))
$('unlink').addEventListener('click', () => {
  if (confirm('Unlink this number? You will need to scan a new QR code.')) run($('unlink'), $('wa-problem'), () => call('/api/unlink', {}))
})
$('log-out').addEventListener('click', async () => {
  await call('/api/logout', {})
  location.href = '/login'
})
addEventListener('hashchange', () => state && render())

// Wait for each answer before asking again.
for (;;) {
  await refresh()
  await new Promise(resolve => setTimeout(resolve, 2000))
}
