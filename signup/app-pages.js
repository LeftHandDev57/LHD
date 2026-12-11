// Longer, plain-text descriptions for the per-app pages (/apps/<id>) and the About page.
// Kept apart from apps.js; apps.json carries only `for` from here (appsDocument), the paragraphs stay page-only.
// Every fact here comes from the app's own code or its own public pages; nothing is a guess.
// Plain text only: renderers escape it. `for` says who the app is for; `paragraphs` describe it.

export const APP_PAGES = Object.freeze({
  mail: {
    for: 'People with a LeftHandDev mailbox.',
    paragraphs: [
      'LeftHandDev Mail is the webmail for @lefthanddev.com mailboxes. You sign in with your LeftHandDev account, read and write mail in the browser tab, and sign out when you are done. The mail itself stays on the LeftHandDev mail server; the browser only keeps a copy of the webmail program so it opens faster.',
      'If you prefer a mail program such as Thunderbird or the mail app on your phone, you can create a mail-app password for it and revoke it later. Mailboxes are offered to invited accounts for now.',
    ],
  },
  cloud: {
    for: 'Invited LeftHandDev accounts that want somewhere to keep files.',
    paragraphs: [
      'LeftHandCloud is file storage for LeftHandDev accounts: folders, uploads and sharing with other people, in the browser. You sign in with your LeftHandDev account.',
      'Documents, spreadsheets and slides stored in LeftHandCloud open in OfficeCraft, and saving puts them back in LeftHandCloud. It is offered to invited accounts while it is being built.',
      'Each person has 10 GB while LeftHandCloud is by invitation. Deleted files stay in the trash for 30 days, so a file removed by mistake can be brought back, and you can share a folder with another person instead of emailing copies.',
    ],
  },
  bookshelf: {
    for: 'Students reading for a course, and the teachers who assign the reading.',
    paragraphs: [
      'bookSHelf publishes open textbooks rewritten for the student who actually reads them: plain-English explanations, worked examples and solutions you can open when you are ready to check your work. The shelf includes Integrated Math 1, Introduction to Statistics and Calculus Volume 1.',
      'Anyone can read without an account. Signing in with LeftHandDev lets you save highlights, ink and notes on the pages and slides, and only you can see them. Classes can also run short data activities, where students submit numbers without names and the class sees the results together.',
    ],
  },
  rashio: {
    for: 'Students in an introductory statistics course, and their teachers.',
    paragraphs: [
      'rāSHio (say it ray-she-oh) is a statistics calculator built for the intro course, to replace the shuffle between StatCrunch and a graphing calculator. It starts with a spreadsheet, then covers the procedures of the course: summaries and charts, t-tests, ANOVA, chi-square and probability shading. Every chart redraws as the data changes.',
      'The calculations run in the browser, and data typed into the spreadsheet stays there unless the student saves it. Teachers create classes and choose which tools each class sees; students join with a six-character class code.',
    ],
  },
  vershion: {
    for: 'Teachers who write and print tests.',
    paragraphs: [
      'verSHion turns question banks into printed tests. Old PDFs, scans, screenshots and Word documents become clean, editable questions, and verSHion lays them out as exams with shuffled versions and an answer key.',
      'Question banks and exams stay on the teacher’s own device. Teachers can choose to share questions in a shared question pool, which is open to approved teacher accounts only.',
      'Teachers who choose it can use AI to convert pages into questions and to help grade from photos of student work. The photos are kept only on the teacher’s device.',
    ],
  },
  dad: {
    for: 'Teachers building assessments.',
    paragraphs: [
      'D.A.D, the Dynamic Assessment Developer, is a sibling of verSHion built from the same code. It is aimed at building assessments, and it includes a helper for MyOpenMath, the online homework system.',
      'Like verSHion, it keeps a teacher’s banks and exams on their own device, and it uses its own sign-in for now.',
      'Because it shares verSHion’s code, D.A.D can also turn pages from old tests, scans and screenshots into editable questions, and print exams with shuffled versions and an answer key.',
    ],
  },
  officecraft: {
    for: 'Anyone who needs to open or edit everyday documents.',
    paragraphs: [
      'OfficeCraft puts documents, spreadsheets, slides and PDFs as tabs in one window. It opens .docx, .xlsx and .pptx files, and it includes equaSHion for typing equations and verSHion for building tests.',
      'OfficeCraft keeps no documents on a server. Files stay in a folder you choose, in the browser’s private storage, or in LeftHandCloud if you open them from there.',
      'Every part of OfficeCraft is written in Rust and runs in the browser. Signing in with LeftHandDev is optional; it keeps only your account id and email, for eight hours, and any AI features you turn on talk only to the AI service you set up yourself.',
    ],
  },
  inishial: {
    for: 'Teachers, students and the parents or guardians who sign the syllabus.',
    paragraphs: [
      'iniSHial is a living course syllabus that parents and students initial section by section, so a signature means they read the late-work policy and not just the last page. Teachers publish the syllabus and upload a class roster.',
      'Students set up their access with their school and student ID, parents receive an access code by email, and each initial is recorded with the section it belongs to. Teachers see who has read what for their own classes only.',
      'Students and parents do not need an email password: they sign in with a username and an access code. A teacher can reprint a lost code, and deleting a class removes its roster and initials.',
    ],
  },
  shcode: {
    for: 'Students learning JavaScript, and the teachers who run the class.',
    paragraphs: [
      'seSHion is a JavaScript classroom: lessons, an editor in the browser, and checks that grade the code as students work. It is the course its author teaches, starting with the software lifecycle and variables and building up from there.',
      'Students join a class with a code from their teacher. Teachers see each student’s progress and grades, set due dates and post announcements, and students can share projects with their class.',
      'Students can save versions of their work and go back to an earlier one, and an AI helper can explain an error when they are stuck. Teachers can export grades for their gradebook.',
    ],
  },
  '4u3d': {
    for: 'Customers of a small 3D-printing shop.',
    paragraphs: [
      '4U3D is an independent 3D-printing shop whose website is built and hosted by LeftHandDev on publiSH, a platform for small-business websites. The shop is opening soon; until then it takes requests for bespoke pieces and repairs.',
      'Orders, payments, shipping and returns are between customers and 4U3D, under the shop’s own terms. Card payments are handled by Stripe.',
      'Pieces are printed to order in PLA or PETG. The shop ships within the United States and also offers local pickup, and a piece that arrives damaged or defective is reprinted or refunded under the shop’s returns policy.',
    ],
  },
});

export const SITE_DESCRIPTION = 'Left Hand Dev makes browser-based education apps for math, statistics and computer science classes: open textbooks, a statistics calculator, test builders and a JavaScript classroom, written by a teacher for teachers and students.';
