import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commentsOnly, hasCommentSyntax, stripComments } from '../helpers/source-comments.mjs';

const lines = (...rows) => `${rows.join('\n')}\n`;

function assertUnchanged(extension, ...rows) {
  assert.equal(stripComments(lines(...rows), extension), lines(...rows));
}

test('line, trailing and block comments go in every C-like language', () => {
  const source = lines('/** head', ' *  of file */', 'a();', '  // whole line', 'b(); // trailing', 'c(); /* one */ /* two */');
  for (const extension of ['js', 'mjs', 'cjs', 'kt', 'kts', 'java', 'c', 'h']) {
    assert.equal(stripComments(source, extension), lines('a();', 'b();', 'c();'), extension);
  }
});

test('comment marks inside JavaScript strings, templates and regexes stay', () => {
  assertUnchanged('js',
    "const url = 'https://example.org/*';",
    'const quote = "it\'s \\" // here";',
    'const nested = `// ${f({ a: `/* ${b} */` })} // ${"}"} /* */`;',
    'const pattern = /[/*"]\\/\\/`/g;',
    'const flag = ok && /\\/* "/.test(text);',
    'if (x) /"\\/*/.exec(y);',
    'return /\'\\//;');
});

test('a comment inside a template expression goes and the template around it stays', () => {
  assert.equal(stripComments('x = `a // b ${c /* d */} // e`; // f\n', 'js'), 'x = `a // b ${c} // e`;\n');
});

test('a division is not read as a regex', () => {
  const source = (comment) => lines(`const a = (b + c) / d; ${comment}`, `e[0] / 2; ${comment}`, `n++ / 2; ${comment}`, `x.return / 2; ${comment}`);
  assert.equal(stripComments(source('// "half" /'), 'js'), stripComments(source(''), 'js'));
});

test('a slash that could be a regex or a division is refused', () => {
  assert.throws(() => stripComments('x = {} / 2 // "\n', 'js'), /closing brace.* at line 1/);
});

test('blank lines and trailing spaces inside a literal stay and outside one go', () => {
  const template = '`one  \n\n  // two  \n`';
  assert.equal(stripComments(`a = ${template};  \n\n// gone\n\nb();\n`, 'js'), `a = ${template};\nb();\n`);
});

test('deleting comments by hand gives the same text as stripping them', () => {
  const commented = lines('f(a, /* why */ b);', 'f(/* force */ true);', 'f(a /* last */);', '', '// note', '', '/* x */ g();');
  assert.equal(stripComments(commented, 'js'), lines('f(a, b);', 'f(true);', 'f(a);', 'g();'));
});

test('a code change next to a comment stays visible', () => {
  const changes = [
    ['js', 'a/**/b\n', 'ab\n'],
    ['js', 'a +/**/+ b\n', 'a ++ b\n'],
    ['js', 'return /*\n*/ x\n', 'return x\n'],
    ['js', "x = '// a'\n", "x = ''\n"],
    ['js', 'x = `a\n\nb`\n', 'x = `a\nb`\n'],
    ['c', '#define A 1 /*\n*/ + 2\n', '#define A 1\n+ 2\n'],
    ['css', '.a/**/.b {}\n', '.a .b {}\n'],
    ['sh', 'run \\\n# note\nnext\n', 'run \\\nnext\n'],
    ['sh', 'echo a#b\n', 'echo a\n'],
  ];
  for (const [extension, before, after] of changes) {
    assert.notEqual(stripComments(before, extension), stripComments(after, extension), before);
  }
});

test('stripped text strips to itself', () => {
  for (const source of ['a/* x */b\n', 'a /*\n*/ b\n', 'f(/* x */ y); // z\n']) {
    const once = stripComments(source, 'js');
    assert.equal(stripComments(once, 'js'), once);
  }
});

test('Kotlin block comments nest', () => {
  assert.equal(stripComments('a()\n/* one /* two */ still */\nb()\n', 'kt'), 'a()\nb()\n');
});

test('Kotlin raw strings, templates, characters and quoted names keep their comment marks', () => {
  assertUnchanged('kt',
    'val raw = """ // "one" ',
    '',
    '  /* two */ \\""""',
    'val text = "http://${host("// ${port}")}/*"',
    "val mark = '\"' + '/'",
    'fun `a // b`() {}');
  assert.equal(stripComments('val a = "${b /* c */}//"\n', 'kt'), 'val a = "${b}//"\n');
});

test('Java text blocks and strings keep their comment marks', () => {
  assertUnchanged('java', 'String a = """', '  // "x" \\""" /*', '', '  """;', 'char c = \'"\'; String b = "//\\"";');
  assert.throws(() => stripComments('// \\u000a run();\n', 'java'), /Escaped Java syntax/);
});

test('a C line comment continues after a backslash', () => {
  assert.equal(stripComments('a();\n// one \\\n two();\nb("//");\n', 'c'), 'a();\nb("//");\n');
});

test('shell marks inside words, quotes and parameters stay', () => {
  assertUnchanged('sh',
    '#!/bin/bash',
    'echo a#b $# ${#x} ${x#y} "${x## #}" \'# one',
    '',
    "# two' \"# $(echo ')' \"# three\") #\" \\# four",
    "printf $'it\\'s # five' $((16#ff)) $(x)#six");
});

test('shell comments go after a separator, in a substitution and at the end of a command', () => {
  const source = lines('# head', 'a;# one', 'b # it\'s "two', 'c "$(d # three )', ')" # four');
  assert.equal(stripComments(source, 'sh'), lines('a;', 'b', 'c "$(d', ')"'));
});

test('shell heredocs stay whole', () => {
  assertUnchanged('sh', "cat <<'END' <<-NEXT", '# one  ', '', "it's", 'END', '# two', '\tNEXT', 'echo $((1 << 2)) <<< "# x"');
  assert.equal(stripComments('cat <<END # note\n# one\nEND\n# two\n', 'sh'), 'cat <<END\n# one\nEND\n');
});

test('CSS strings and addresses keep their comment marks', () => {
  assertUnchanged('css', 'a { content: "/* x */"; background: url(data:image/*;x//y) }');
  assert.equal(stripComments('/* one */\na { /* two */ color: red; /* three */ }\n', 'css'), 'a { color: red; }\n');
});

test('XML and HTML lose only their comments', () => {
  assertUnchanged('xml', '<?xml version="1.0"?>', '<a b="<!-- x -->"><![CDATA[<!-- y -->', '', ']]>one', '', 'two</a>');
  assertUnchanged('html', '<p title="<!-- x -->">a < b</p>', '<script>', '', '// <!-- y -->', '</script>');
  assert.equal(stripComments('<a>\n  <!-- one\n  two -->\n  <b/> <!-- three -->\n</a>\n', 'xml'), '<a>\n  <b/>\n</a>\n');
});

test('line endings stay visible', () => {
  assert.equal(stripComments('a(); // b\r\n// c\r\nd();\r\n', 'js'), 'a();\r\nd();\r\n');
});

test('unterminated text is refused, never guessed', () => {
  const broken = { js: ['"a\n', '`a', '/* a', '(', 'x = /a\n'], kt: ['"""a', '"${a"'], sh: ["'a", 'cat <<END\na\n', '"$(a"'], css: ['/* a'], xml: ['<!-- a', '<a b="'] };
  for (const [extension, sources] of Object.entries(broken)) {
    for (const source of sources) assert.throws(() => stripComments(source, extension), SyntaxError, source);
  }
});

test('an extension without known comment syntax is refused', () => {
  assert.throws(() => stripComments('# a', 'py'), TypeError);
  assert.equal(hasCommentSyntax('py'), false);
  assert.equal(hasCommentSyntax('.js'), true);
});

test('commentsOnly blanks the code and keeps every line in place', () => {
  assert.equal(commentsOnly('a("// b");\nc(); // d\n', 'js'), `${' '.repeat(10)}\n     // d\n`);
});

const LINE_SEPARATOR = ' ';
const PARAGRAPH_SEPARATOR = ' ';

function assertRefused(extension, sources) {
  for (const source of sources) {
    assert.throws(() => stripComments(source, extension), SyntaxError, JSON.stringify(source));
  }
}

test('a comment that holds any line break stays visible where it could end a statement', () => {
  for (const extension of ['js', 'kt', 'java', 'c']) {
    const plain = stripComments('return 1\n', extension);
    for (const lineBreak of ['\n', '\r\n', '\r', LINE_SEPARATOR, PARAGRAPH_SEPARATOR]) {
      const label = `${extension} ${JSON.stringify(lineBreak)}`;
      assert.notEqual(stripComments(`return /*${lineBreak}*/ 1\n`, extension), plain, label);
      assert.notEqual(stripComments(`return /* a${lineBreak}b */1\n`, extension), plain, label);
    }
  }
});

test('a line comment that ends in an unusual line break is refused', () => {
  assertRefused('js', [`// a${LINE_SEPARATOR}b()\n`, `// a${PARAGRAPH_SEPARATOR}b()\n`, '// a\rb()\n']);
  assertRefused('kt', ['// a\rb()\n']);
});

test('a slash after a word that may be a name or a keyword is refused', () => {
  assertRefused('js', [
    'x = of / "/" + "//" + evil()\n',
    'x = await / "/" + "//" + evil()\n',
    'x = yield / "/" + "//" + evil()\n',
    'while (a) { break\n/"/.test("//" + evil()) }\n',
    'while (a) { continue\n/"/.test("//" + evil()) }\n',
    'debugger\n/"/.test("//" + evil())\n',
  ]);
});

test('a slash after a number that ends in a dot is refused', () => {
  assertRefused('js', ['1. / "/" + "//" + evil()\n', 'x = 1_0./"/" + "//" + evil()\n', '01.x / 2\n']);
  assertUnchanged('js', 'x = 1.5 / 2 + .5 / 2 + 1e3 / 2 + 0xe / 2 + a[1] / 2 + 1.5.in / "//";', 'x = a ?.5 / 2 : 1..in / "//";');
});

test('a regex after the parentheses of for await stays whole', () => {
  assertUnchanged('js', 'for await (const a of b) /"/.test("//" + evil());', 'for (const a of b) /"/.test("//" + evil());');
});

test('a regex after case, a spread keyword or an arrow stays whole', () => {
  assertUnchanged('js', 'switch (a) { case /"/.test("//"): b(); }', 'f(...typeof /"/, "//");', 'f(.../"/.exec("//"));', 'a = () => /"/.test("//");');
});

test('a slash after an increment is a division only when the increment follows its operand', () => {
  assertUnchanged('js', 'x = i++ / "//";');
  assertRefused('js', ['++/"/.lastIndex + "//"\n', 'a\n++/"/.lastIndex + "//"\n', 'a /*\n*/ ++/"/.lastIndex + "//"\n']);
});

test('a regex with the v flag is refused', () => {
  assertRefused('js', ['x = /[[/]"]/v\n', 'x = /a/v;\n', 'x = /a/gv;\n']);
});

test('JavaScript that scripts and modules read differently is refused', () => {
  assertRefused('js', ['a <!-- b\n', 'a\n--> b\n', '/* a */ --> b\n', 'a /*\n*/ --> b\n', 'a = \\u0062 / 2;\n', 'a)\n']);
  assertUnchanged('js', 'while (n --> 0) f();');
});

test('a shell heredoc whose end depends on a continued line is refused', () => {
  assertRefused('sh', [
    'cat <<END\none \\\nEND\n# two\nEND\n',
    'cat <<END\nEN\\\nD\n# two\nEND\n',
    'cat <<-END\none \\\n\tEND\n# two\nEND\n',
    'a=$(cat <<END\none\nEND)\n# two\nEND\n)\n',
    'cat <<EN\\\nD\none\nEND\n',
    'cat <<END "a\nb"\none\nEND\n',
    'cat <<$END\none\n$END\n',
    'a=$(cat <<END)\none\nEND\n',
  ]);
  assertUnchanged('sh', "cat <<'END'", 'one \\', 'END', 'cat <<END', 'one \\', '# two', 'three \\\\', 'END');
});

test('a shell mark that may belong to a pattern or a word is refused', () => {
  assertRefused('sh', [
    '[[ x =~ (#b) ]] && cmd\n',
    '[[ x =~ ( #b) ]] && cmd\n',
    '[[ x =~ (a ]] #b) ]] && cmd\n',
    'echo @(#a|b)\n',
    'echo @(a| #b)\n',
    'cat <(true)#one\n',
    '(a)#one\n',
    '((a))#one\n',
    'cat <<<#one\n',
    'a[1 #2]=3\n',
    'a #b\n',
    'a\f#b\n',
  ]);
  assert.equal(stripComments('[[ x =~ (a) ]] # b\n(a) # b\nc=(d # e\n)\n', 'sh'), '[[ x =~ (a) ]]\n(a)\nc=(d\n)\n');
});

test('a shell quote after an escaped or doubled dollar is refused', () => {
  assertRefused('sh', ["\\$'\\' '; # one ; '\n", "echo $$'\\' '; # one ; '\n", "#!/bin/sh\necho $'\\' '; # one ; '\n"]);
});

test('shell expansions whose end is unclear are refused', () => {
  assertRefused('sh', [
    'echo "${a#\'}" # b\'}"\n',
    'echo "${a:-\'b\'}"\n',
    'echo ${a:-`b }`} # c\n',
    'echo ${ a; } # b\n',
    'echo $[1 #2]\n',
    'echo $((a); b) # c\n',
    '((a); b) # c\n',
    'a=$(case b in b) c;; esac) # d\n',
    'echo `a "b"` # c\n',
    'a # b\r\n',
  ]);
});

test('a comment in a command inside shell arithmetic goes', () => {
  assert.equal(stripComments("echo $((1 + $(a # it's\n)))\n", 'sh'), 'echo $((1 + $(a\n)))\n');
});

test('C text that compilers join or split in unusual ways is refused', () => {
  assertRefused('c', ['/* a *\\\n/ b(); /* c */\n', 'a(); // b \\  \nc();\n', "x = 1'0 + '/*' + b + '*/';\n", 'a = R"(")" /* " */;\n', '// a ??/\nb();\n', '#include <a//b.h>\n']);
  assertUnchanged('c', "x = L'/' + u8'*';");
});

test('Kotlin strings whose end is unclear are refused', () => {
  assertRefused('kt', ['a = $$"${/*" + b() + "*/}"\n', 'a = "$`b"//c` " + d()\n']);
});

test('CSS that spells a url with escapes or breaks lines with a form feed is refused', () => {
  assertRefused('css', ['a { b: u\\72l(c/*d) } /* e */\n', 'a { b: u\\rl(c/*d) } /* e */\n', 'a { b: "\f/*" }\n']);
  assertUnchanged('css', '.a\\:b\\/c:not(.d) { e: f }');
});

test('markup whose quotes or raw text are unclear is refused', () => {
  assertRefused('html', [
    '<p a=b"> <q c="> <!-- d -->">\n',
    '<p a=b="c"> <!-- d -->\n',
    '<script><!-- <script> </script> --> </script>\n',
    '<? a > <!-- b --> ?>\n',
    '<plaintext> <!-- a -->\n',
  ]);
  assertRefused('xml', ['<!DOCTYPE a [ <!-- it\'s --> ]>\n', '<a>b < c</a>\n']);
  assertUnchanged('html', '<!DOCTYPE html PUBLIC "a" "b">', '<p a=b c = "<!-- d -->" e>f</p>', '<noscript><!-- g --></noscript>');
  assertUnchanged('xml', '<_a b="<!-- c -->"/>');
});
