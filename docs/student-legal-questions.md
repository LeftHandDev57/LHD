# Student features: questions for counsel and the district

Status: draft for review. Not legal advice. Nothing here is published yet.

## What this covers

LeftHandDev runs bookSHelf, a class reading site for schools, and the sign-up site that gives
students one account for it. A teacher makes a class code; a student 13 or older joins with the
code and their name, and gets a LeftHandDev account with one email address. Students use the site
to read, answer writing prompts and ask an AI tutor questions about what they are reading.

The privacy notice and terms for this are written and built, but held back until the questions
below are answered. Each answer changes a specific paragraph; the pages carry no other open issues.

## A. Age and consent

1. **Can a student aged 13 to 17 accept the terms themselves, or must a parent, guardian or the
   school accept on their behalf?**
   The page currently says a student 13 or older can join and agrees to the terms.

2. **Is "use your real name" acceptable, or should the name be optional?**
   The student types a first and last name on the tutor page. It appears on the teacher's class
   roster and nowhere public.

## B. What is kept, and for how long

3. **How long should class information be kept?**
   The page proposes the end of the school year plus 60 days, then deletion, unless the teacher
   keeps the class running. This is a starting suggestion, not a decision.

4. **How should a request from a parent or guardian be verified before we act on it?**
   A student, parent, guardian or the school can ask through the contact form to see, correct or
   delete a student's information, and we answer within 30 days. The page does not yet say how we
   confirm that a caller is the parent.

5. **Is a self-service delete button needed before students use the site?**
   Today a student cannot delete their own account; deletion is a request through the contact
   form. Building a delete button is possible, and would delay launch.

6. **Are the periods for an account that is never confirmed right?**
   An account whose email is never confirmed is deleted after about 14 days; bookSHelf deletes its
   class record, the typed name and the tutor sign-ins by day 17.

7. **Is 400 days the right period for the record of password resets?**
   Each reset a teacher starts is recorded as the teacher's account id, the student's account id
   and the time. The record never contains the reset code, an email address or a password, and is
   deleted after 400 days.

## C. The reset code a teacher holds

8. **A teacher can create a one-time code that resets a student's password. It lasts one hour,
   works once, is never emailed, and signs the student out. Is a teacher-held credential for a
   minor's account acceptable to the district?**
   **And should a parent or the school be told when one is used?** Each use is recorded, but nobody
   is notified today, because the address on a student account may be wrong or may belong to
   someone else.

## D. Who can see account records

9. **Is the operator's access to account records acceptable as written, and must a district
   agreement list it?**
   LeftHandDev is run by one person, who can see account records when needed to run the service or
   answer a request. No other person has that access.

## E. The AI tutor

10. **Does a named student account using an AI tutor need a district agreement before students use
    it? Which California rules apply (SOPIPA, FERPA), and must student pages be separate from the
    adult pages on the same site?**

11. **Is naming the AI providers acceptable as written: Cloudflare Workers AI, with ollama.com as a
    fallback? Is the description enough on its own, or must a district agreement list them too?**
    Each question is sent without the student's name or email. The conversation is shown in the
    student's browser, and the tutor handler keeps a daily count per account, not the question
    text (checked in that handler's code on 13 December 2026). The page names both providers and
    what they receive.

## F. Names on the roster

12. **Full first and last name, or first name and last initial?**
    Full name is the current choice; the smaller option is available if preferred.

## G. Not a legal question, but also blocking

The district's network filter currently blocks the sign-up and password-reset pages, so a student
on a school network cannot reach them. This needs the site re-categorized by the filter vendor.
**Who at the district submits that request?**

## What happens with the answers

Each numbered answer settles one paragraph and removes one held-back note from the pages. When all
of them are in, the privacy notice and terms can be published, and only then can student sign-up be
switched on. The drafts are `privacy.html`, `privacy/bookshelf.html` and `terms.html` in the
LeftHandDev site repository.
