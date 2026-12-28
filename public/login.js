const form = document.getElementById('login')
const error = document.getElementById('error')

form.addEventListener('submit', async event => {
  event.preventDefault()
  const button = form.querySelector('button')
  button.disabled = true
  error.textContent = ''
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Post-Once': '1' },
      body: JSON.stringify({ password: document.getElementById('password').value }),
    })
    if (res.ok) location.href = '/'
    else error.textContent = (await res.json()).error
  } catch {
    error.textContent = 'The app did not answer. Try again in a minute.'
  } finally {
    button.disabled = false
  }
})
