// The stand scenario core 6 in pi-web, the body in ./06-contact.tui.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { contact } from './06-contact.tui.test.ts'
web(
  import.meta.url, 'core 6: contact_supervisor answered in the same turn', contact, CORE
)
