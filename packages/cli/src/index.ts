#!/usr/bin/env node

import { protectTerminal } from './terminal.js'
import { program } from './program.js'

protectTerminal()

program.parse()
