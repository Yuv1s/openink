import { useEffect, type ReactNode } from 'react'
import { ArrowLeft, ChevronDown } from 'lucide-react'
import { LETTER, MOD } from '@/commands'
import { Button } from '@/components/ui/button'
import { NAMES, type OwnType } from '@/lib/edit/items'
import { hasLinks } from '@/lib/link/courier'
import { offered } from '@/lib/send/window'

const LINK = 'rounded-xs underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50'

const KEYS: [keys: string, does: string][] = [
  [`${MOD}K`, 'Find a tool or screen by its name'],
  ['Tab', 'Go to the next item, field or button'],
  ['Enter', 'Put what you picked in the middle of the page, or edit the text you chose'],
  ['Arrow keys', 'Move what you chose. Hold Shift for bigger steps.'],
  ['Delete', 'Remove what you chose'],
  ['Esc', 'Stop, or choose nothing'],
  [`${MOD}D`, 'Duplicate what you chose'],
  [`${MOD}A`, 'Choose everything'],
  [`${MOD}Z`, 'Undo'],
  [`${MOD}Y`, 'Redo'],
  [`${MOD}+ or ${MOD}-`, 'Zoom in or out'],
  [`${MOD}0`, 'Fit the width'],
]

const TOPICS: { id: string; title: string; questions: { question: string; answer: ReactNode }[] }[] = [
  {
    id: 'signing',
    title: 'Signing',
    questions: [
      {
        question: 'How do I sign a PDF?',
        answer: <ol className="list-decimal space-y-2 pl-5">
          <li>Open the PDF from Home.</li>
          <li>Choose Signature. The first time, you draw it, type it or upload a picture of it.</li>
          <li>Click or tap where it goes. You can drag it to move it, and drag a corner to resize it.</li>
          <li>Choose Finish, check your details, then choose Finish and download. Your signed copy goes to your downloads.</li>
        </ol>,
      },
      {
        question: 'What does Suggest do?',
        answer: <p>It looks for lines such as “Signature:” and “Date:” and marks what could go there. Nothing is added until you choose a mark. It can miss a place, and it can't read a scanned page, so check the document yourself.</p>,
      },
      { question: 'How do I change or delete my signature?', answer: <p><a className={LINK} href="#/settings">Settings</a> has your signatures and initials. Documents you've already placed them in don't change.</p> },
      {
        question: 'Can I send it to someone else to sign?',
        answer: <ol className="list-decimal space-y-2 pl-5">
          <li>Open the PDF and choose Ask others to sign. Add each person in the order they should sign.</li>
          <li>Place the fields each of them has to fill in, then choose Send.</li>
          <li>{hasLinks ? 'Choose Make the link, then send the link to the first person. If you sign first, you make the link once you have signed.' : offered().length > 0 ? 'Send it from your own Gmail or Outlook, or save or share the PDF and send it yourself.' : "Save or share the PDF. OpenInk can't send it for you, so use your own email or messages and attach the file yourself."}</li>
          <li>{hasLinks ? 'They open the link and sign the PDF right there, and the signed copy goes back through the link. If someone signs after them, they send that person the same link.' : 'They open it in OpenInk, sign, and send it on.'} Nobody needs an account.</li>
        </ol>,
      },
      {
        question: 'How do I see who has signed?',
        answer: <p>Home says whose turn it is. When a signed PDF comes back to you, open it in OpenInk and Home updates. {hasLinks && "With a link, OpenInk looks for new signatures while it's open. "}For a PDF you sent, it only knows about files you open. To ask again, open it and choose Remind. <a className={LINK} href="#/verify">Verify</a> lists who signed and when, and gives you the PDF as each person signed it.</p>,
      },
      {
        question: 'Can I use the same document again with other people?',
        answer: <p>Yes. Ask others to sign, place the fields, then choose Send and Keep as a template. Give each person a role, like Client. The template is on Home, and each time you choose it you get a new document that asks for the names. To change a template, start a new document from it, keep that as a new template, then delete the old one.</p>,
      },
      {
        question: 'Does OpenInk check who signed?',
        answer: <p>No. It checks that each person only filled in their own fields and that nothing else changed. Anyone who has the file can sign as the person it names. If it matters, ask them by phone.</p>,
      },
    ],
  },
  {
    id: 'editing',
    title: 'Forms and pages',
    questions: [
      {
        question: "Why can't I type in a form field?",
        answer: <p>Text fields, checkboxes, radio buttons and dropdowns can be filled in. List boxes and password fields can't, nor can forms made only in an older Adobe format called XFA, and scripts inside a PDF never run. If a field doesn't work, use the Text tool to type on top of it.</p>,
      },
      { question: 'How do I turn, move or add pages?', answer: <p>Choose Pages in the document. You can turn, move and delete pages, add a blank one, or add another PDF.</p> },
      {
        question: 'Does Whiteout remove what is under it?',
        answer: <p>No. It only covers it. The text under it stays in the file, and someone can still find it. Don't use it to hide anything secret.</p>,
      },
    ],
  },
  {
    id: 'sealing',
    title: 'The digital signature',
    questions: [
      {
        question: 'What is the seal?',
        answer: <p>It's a digital signature: data in the file that lets a PDF app tell if the file changed after you signed it. You can turn it off when you finish. Your name and email are in it, and anyone with the file can read them.</p>,
      },
      {
        question: "Why does Acrobat say it doesn't know the signer?",
        answer: <p>OpenInk makes your certificate on this device, so no outside authority has checked who you are. Acrobat can still tell whether the file changed. If you need a certificate that proves who you are, buy one from a recognized authority and import it in <a className={LINK} href="#/settings">Settings</a>.</p>,
      },
      { question: 'How do I check a PDF someone sent me?', answer: <p>Open it in <a className={LINK} href="#/verify">Verify a PDF</a>. It shows whether the file changed since it was signed, and the name and issuer its certificate claims. OpenInk doesn't check either of those, and anyone can make a certificate with any name in it. If it matters, ask the signer.</p> },
      {
        question: 'Is it legally valid?',
        answer: <p>OpenInk can't tell you that, and nothing here is legal advice. Whether an electronic signature holds depends on the document, the place and how it was signed. For something important, ask a qualified person.</p>,
      },
    ],
  },
  {
    id: 'files',
    title: 'Your files',
    questions: [
      ...(hasLinks
        ? [
            {
              question: 'Who can open a signing link?',
              answer: <p>Anyone who has it, and they can sign as the person whose turn it is. OpenInk doesn't check who they are, so send the link only to that person, and call them if it matters. A link works for 30 days after the day you made it, or until you stop it.</p>,
            },
          ]
        : []),
      { question: 'Where are my documents kept?', answer: <p>In this browser, on this device. {hasLinks ? "Only when you make a link or sign from one does a locked copy go to OpenInk's server, which can't open it." : 'OpenInk has no server to send them to.'} Anyone who can use this browser profile can open them.</p> },
      {
        question: 'Can I lose them?',
        answer: <p>Yes. Clearing this site's data deletes them, and some browsers clear it when a device runs low on space. <a className={LINK} href="#/settings/data">Back up</a> what matters. You choose a passphrase for the backup, and nobody can open it without that. You can also restore it on another device, where it replaces everything OpenInk keeps there.</p>,
      },
      { question: 'Does it work offline?', answer: <p>Yes, after your first visit. Most browsers can also install it as an app, from their menu.</p> },
      { question: 'How large can a PDF be?', answer: <p>Up to 100 MB and 1,000 pages.</p> },
    ],
  },
]

export function Help() {
  useEffect(() => {
    document.title = 'Help · OpenInk'
    return () => void (document.title = 'OpenInk')
  }, [])
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col px-4 sm:px-8">
      <header className="flex h-16 shrink-0 items-center gap-2">
        <Button asChild variant="ghost" className="-ml-2">
          <a href="#/">
            <ArrowLeft className="size-5" strokeWidth={1.5} aria-hidden />
            <span className="max-sm:sr-only">Home</span>
          </a>
        </Button>
        <h1 className="text-lg font-semibold">Help</h1>
      </header>
      <main className="grid flex-1 content-start gap-10 pt-2 pb-12 text-sm sm:pt-6">
        {TOPICS.map(({ id, title, questions }) => (
          <Topic key={id} id={id} title={title}>
            {questions.map(({ question, answer }) => (
              <Question key={question} question={question}>
                {answer}
              </Question>
            ))}
          </Topic>
        ))}
        <div className="pointer-coarse:hidden">
          <Topic id="keyboard" title="Keyboard">
            <Question question="Shortcuts">
              <Keys rows={KEYS} />
            </Question>
            <Question question="Tools">
              <p className="mb-3">While you're working in the document, press a letter to pick a tool.</p>
              <Keys rows={Object.entries(LETTER).map(([type, letter]) => [letter, NAMES[type as OwnType]])} />
            </Question>
          </Topic>
        </div>
      </main>
    </div>
  )
}

function Topic({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-3">
      <h2 id={id} className="text-base font-semibold">
        {title}
      </h2>
      <div className="divide-y divide-foreground/8 rounded-lg bg-card ring-1 ring-foreground/8">{children}</div>
    </section>
  )
}

function Question({ question, children }: { question: string; children: ReactNode }) {
  return (
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4 rounded-lg px-5 py-3 font-medium text-pretty outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-sm:px-4 [&::-webkit-details-marker]:hidden">
        {question}
        <ChevronDown className="size-5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-open:rotate-180 motion-reduce:transition-none" strokeWidth={1.5} aria-hidden />
      </summary>
      <div className="px-5 pb-5 text-pretty text-muted-foreground max-sm:px-4">{children}</div>
    </details>
  )
}

function Keys({ rows }: { rows: [keys: string, does: string][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">
      {rows.map(([keys, does]) => (
        <div key={keys} className="contents">
          <dt className="font-medium whitespace-nowrap text-foreground">{keys}</dt>
          <dd>{does}</dd>
        </div>
      ))}
    </dl>
  )
}
