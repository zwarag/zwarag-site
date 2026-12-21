(() => {
  const domain = 'zwarag.com'
  if (location.origin !== `https://${domain}`) return
  const path = location.pathname.replace(/\/index\.html$/, '/')
  if (!['/', '/zwarag/', '/drilla/', '/drilla/play/', '/drilla/game/web/'].includes(path)) return

  function send(name) {
    if (navigator.globalPrivacyControl || navigator.doNotTrack === '1' || window.doNotTrack === '1') return

    const event = { name, domain, url: location.origin + path }
    if (name === 'pageview') {
      const tags = new URLSearchParams(location.search).getAll('t')
      const tag = tags.length === 1 ? tags[0] : ''
      if (['x', 'github', 'linkedin', 'x-launch'].includes(tag)) {
        event.url += `?utm_source=${tag}`
      } else if (/^[0-9]{1,4}$/.test(tag)) {
        event.url += `?utm_source=link-${tag}`
      } else if (document.referrer) {
        const source = new URL(document.referrer).hostname.replace(/^www\./, '')
        if (['kavan.at', 'x.com', 't.co', 'twitter.com', 'github.com', 'reddit.com', 'google.com', 'google.at', 'google.de', 'youtube.com', 'news.ycombinator.com'].includes(source)) {
          event.referrer = `https://${source}/`
        }
      }
    }

    fetch('https://analytics.qtq.at/api/zwarag/event', {
      method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
      body: JSON.stringify(event),
    }).catch(() => { /* Analytics is optional. Never retry a blocked request. */ })
  }

  send('pageview')
  document.addEventListener('beat-started', () => send('Beat started'), { once: true })
  document.addEventListener('replay-sound-on', () => send('Video sound on'), { once: true })
  document.addEventListener('click', event => {
    const link = event.target.closest('a')
    if (link?.href === 'https://x.com/zwarag') send('X profile click')
    if (link?.hostname === 'github.com' && link.pathname.endsWith('/mpc-drilla.zip')) send('Download click')
  })
})()
