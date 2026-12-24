# Productionize

Makes existing code safe to run for real users. This skill finds the defects that cause outages, data loss, breaches and silent errors, fixes them with
the smallest change that works, and tells you what still needs a human.

## How to use it

Ask Claude in your own words, or call the skill with a folder:

- "Audit this project for production, change nothing."
- "Get this ready for real users."
- `/productionize src/api`

Commit your work first, so that you can review the result as one diff. Your normal permission prompts apply.

## What it does

1. **Scope.** Picks a tier from evidence in the project, from a small script to a service that handles money or personal data. Each tier owes a different amount.
2. **Audit.** Asks nine questions of every place where code crosses a boundary, such as bad input, failure, two requests at once, growth and access.
3. **Fix.** Makes the smallest change for each finding. A healthy file stays untouched.
4. **Prove.** Writes a test that sends the triggering input, and checks that it fails without the fix.
5. **Report.** Lists what was fixed, what needs a human, and what was not checked.

## What to expect

In our tests it did not find more defects than a current Claude model asked in one line. It added a quarter to a half less code for about the same defects
fixed, and it reports what it left for a human. All numbers and limits are published in the source repository.

## Privacy

This plugin is text only: one skill and its reference pages. It contains no programs, hooks or servers, collects nothing and sends nothing.

## The edition with a server

The source repository also has an edition with a local MCP server that proves each fix by machine, by running its test with and without the change. That
server runs on your computer, so it is not part of this listing. Install one edition or the other, not both:
https://github.com/G26karthik/skill-productionize

## License

MIT
