const comparisons = new Map([
  ['<', '<='],
  ['<=', '<'],
  ['>', '>='],
  ['>=', '>'],
  ['==', '!='],
  ['!=', '=='],
])
const logicals = new Map([
  ['&&', '||'],
  ['||', '&&'],
])

// Solc source ranges and the mutations use byte offsets, including when a file contains Unicode.
function span(location) {
  const [start, length] = location.split(':').map(Number)
  return [start, start + length]
}

const trivia = /^(?:\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/
const tokens =
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[\w$]+|===|==|!=|>=|<=|&&|\|\||<<|>>|[^\s]/g

function canonical(text) {
  return (text.match(tokens) ?? [])
    .filter((token) => !token.startsWith('//') && !token.startsWith('/*'))
    .join(' ')
}

function builtinStatement(node, name) {
  return (
    node?.nodeType === 'ExpressionStatement' &&
    node.expression.nodeType === 'FunctionCall' &&
    node.expression.expression.nodeType === 'Identifier' &&
    node.expression.expression.name === name &&
    node.expression.expression.referencedDeclaration < 0
  )
}

function onlyReverts(node) {
  if (node?.nodeType === 'Block' && node.statements.length === 1) node = node.statements[0]
  return node?.nodeType === 'RevertStatement' || builtinStatement(node, 'revert')
}

function unwrap(node) {
  while (node.nodeType === 'TupleExpression' && node.components.length === 1 && !node.isInlineArray) {
    node = node.components[0]
  }
  return node
}

function canRepeat(node) {
  switch (node.nodeType) {
    case 'Identifier':
    case 'Literal':
      return true
    case 'MemberAccess':
      return canRepeat(node.expression)
    case 'BinaryOperation':
      return canRepeat(node.leftExpression) && canRepeat(node.rightExpression)
    case 'UnaryOperation':
      return ['!', '~', '-'].includes(node.operator) && canRepeat(node.subExpression)
    default:
      return false
  }
}

function isMathMember(node, name) {
  return (
    node.nodeType === 'MemberAccess' &&
    node.memberName === name &&
    node.expression.typeDescriptions?.typeString === 'type(library Math)'
  )
}

function* descendants(node, parent) {
  // Assembly has different operators and source ranges. Solidity expressions never occur inside it.
  if (!node?.nodeType || node.nodeType === 'InlineAssembly') return
  yield [node, parent]
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) yield* descendants(child, node)
    } else {
      yield* descendants(value, node)
    }
  }
}

export function generateMutants(source, ast, contractName) {
  const contract = ast.nodes.find((node) => node.nodeType === 'ContractDefinition' && node.name === contractName)
  if (!contract) throw new Error(`Contract ${contractName} is missing from the compiler AST`)
  const mutations = []
  const read = (start, end) => source.subarray(start, end).toString('utf8')
  const syntax = (node) => read(...span(node.src))

  for (const member of contract.nodes) {
    if (!member.body || member.name.startsWith('_spec')) continue
    if (member.nodeType !== 'FunctionDefinition' && member.nodeType !== 'ModifierDefinition') continue
    const parameters = member.parameters.parameters.map((param) => param.typeDescriptions.typeString)
    const label = `${member.name || member.kind}(${parameters.join(', ')})`

    function add(operator, operation, node, replacement, [start, end] = span(node.src)) {
      mutations.push({
        id: `${label}: ${operation}: ${canonical(syntax(node))}`,
        operator,
        line: 1 + (read(0, span(node.src)[0]).match(/\n/g) ?? []).length,
        start,
        end,
        replacement,
      })
    }

    function removeGuard(node, hasBlock) {
      const [start, end] = span(node.src)
      const trailing = read(end)
      const beforeSemicolon = trivia.exec(trailing)[0]
      const hasTrailingSemicolon = !hasBlock && !read(start, end).endsWith(';')
      if (hasTrailingSemicolon && trailing[beforeSemicolon.length] !== ';') {
        throw new Error(`Missing semicolon after ${syntax(node)}`)
      }
      const stop = hasTrailingSemicolon ? end + Buffer.byteLength(beforeSemicolon) + 1 : end
      const removed = read(start, stop)
      add('guard', 'delete guard', node, `{}${removed.replace(/[^\r\n]/g, '')}`, [start, stop])
    }

    function flipDivision(node) {
      // Solidity's native division rounds down on unsigned values. The ceil rewrite repeats its
      // operands, so it only applies where both can be read again without changing their values.
      if (!/^uint\d+$/.test(node.typeDescriptions?.typeString)) return
      const numerator = unwrap(node.leftExpression)
      const denominator = unwrap(node.rightExpression)
      if (!canRepeat(numerator) || !canRepeat(denominator)) return

      const divisor = syntax(denominator)
      const sum = numerator.nodeType === 'BinaryOperation' && numerator.operator === '-' &&
        numerator.rightExpression.nodeType === 'Literal' && numerator.rightExpression.value === '1' &&
        unwrap(numerator.leftExpression)
      if (sum?.nodeType === 'BinaryOperation' && sum.operator === '+' &&
        canonical(syntax(unwrap(sum.rightExpression))) === canonical(divisor)) {
        const dividend = syntax(unwrap(sum.leftExpression))
        add('rounding', 'ceil -> floor', node, `((${dividend}) / (${divisor}))`)
        return
      }

      const dividend = syntax(numerator)
      add('rounding', 'floor -> ceil', node,
        `((${dividend}) / (${divisor}) + ((${dividend}) % (${divisor}) == 0 ? 0 : 1))`)
    }

    function flipMathCall(node) {
      if (node.names?.length) return
      const { arguments: args, expression } = node
      if (isMathMember(expression, 'ceilDiv') && args.length === 2) {
        add('rounding', 'ceil -> floor', node, `((${syntax(args[0])}) / (${syntax(args[1])}))`)
      }
      if (!isMathMember(expression, 'mulDiv')) return
      if (args.length === 3) {
        const end = span(args[2].src)[1]
        add('rounding', 'floor -> ceil', node, `, ${syntax(expression.expression)}.Rounding.Ceil`, [end, end])
      } else if (args.length === 4 && args[3].nodeType === 'MemberAccess') {
        const rounding = args[3]
        if (rounding.expression.typeDescriptions?.typeString !== 'type(enum Math.Rounding)') return
        if (rounding.memberName === 'Floor') {
          add('rounding', 'floor -> ceil', node, 'Ceil', span(rounding.memberLocation))
        } else if (rounding.memberName === 'Ceil') {
          add('rounding', 'ceil -> floor', node, 'Floor', span(rounding.memberLocation))
        }
      }
    }

    function changeOperator(node) {
      const operator = node.operator
      const logical = logicals.has(operator)
      const replacement = logicals.get(operator) ?? comparisons.get(operator)
      if (!replacement) return
      const left = node.leftExpression
      const right = node.rightExpression
      const leftEnd = span(left.src)[1]
      const rightStart = span(right.src)[0]
      const gap = read(leftEnd, rightStart)
      const before = trivia.exec(gap)[0]
      const after = gap.slice(before.length + operator.length)
      if (!gap.slice(before.length).startsWith(operator) || trivia.exec(after)[0] !== after) {
        throw new Error(`Cannot find ${operator} between the operands of ${syntax(node)}`)
      }
      if (logical) {
        // Keep the AST's existing grouping when the new operator binds more or less tightly.
        add('logical', `${operator} -> ${replacement}`, node,
          `((${syntax(left)})${before}${replacement}${after}(${syntax(right)}))`)
      } else {
        const start = leftEnd + Buffer.byteLength(before)
        add('comparison', `${operator} -> ${replacement}`, node, replacement, [start, start + operator.length])
      }
    }

    for (const [node, parent] of descendants(member.body)) {
      if (node.nodeType === 'IfStatement' && !node.falseBody && onlyReverts(node.trueBody)) {
        removeGuard(node, node.trueBody.nodeType === 'Block')
      } else if (builtinStatement(node, 'require') &&
        (parent?.nodeType !== 'ForStatement' || parent.body === node)) {
        removeGuard(node, false)
      } else if (node.nodeType === 'FunctionCall') {
        flipMathCall(node)
      } else if (node.nodeType === 'BinaryOperation') {
        if (node.operator === '/') flipDivision(node)
        else changeOperator(node)
      }
    }
  }

  // Identical expressions within one function share a description. Number occurrences in source order.
  const counts = new Map()
  for (const mutation of mutations.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const count = (counts.get(mutation.id) ?? 0) + 1
    counts.set(mutation.id, count)
    if (count > 1) mutation.id += ` (#${count})`
  }
  return mutations
}

export function applyMutant(source, { start, end, replacement }) {
  return Buffer.concat([source.subarray(0, start), Buffer.from(replacement, 'utf8'), source.subarray(end)])
}
