# Release notes format

```markdown
## <version> — <YYYY-MM-DD>

### Breaking changes
- <what breaks and what to do instead>

### Features
- <capability> ([#<pr>](<link>))

### Fixes
- <bug that no longer happens>

### Internal
- <refactor, dependency, CI change worth knowing about>
```

Rules:

- Omit empty sections.
- One line per change, imperative or past tense, no trailing period.
- Keep each line under 120 characters.
- Link pull requests or issues when the commit references them.
- If there is no version, use `Unreleased`.
